// The open session's audio (ADR-0009): decodes its assets into the
// engine's shared memory, imports new files, keeps the engine's
// arrangement in step with the project, and reads the meters. One
// module-level instance beside sessionStore and engineStore.
//
// Recording (ADR-0012) hooks in here too: the capture ring lives in this
// session's memory, monitoring follows the armed tracks, and finished takes
// load like imports.
//
// Lifecycle: `open()` when a project is ready, `close()` when the session
// view goes away. `open()` hands the engine store this session's memory
// and sample rate, so the engine started by the first Play already holds
// the decoded audio and runs at the project rate.

import { SvelteSet } from 'svelte/reactivity';
import { importClip, recordTakes, type Take } from '../project/edits';
import {
  CLIP_LEVEL_DEFAULTS,
  isAudioClip,
  type Asset,
  type Project,
  type Track,
  type TrackInput,
} from '../project/model';
import { sessionStore } from '../project/session-store.svelte';
import { armedTracks, silencedTracks } from './armed.svelte';
import { ArrangementSync, type ArrangementTarget, type SyncStatus } from './arrangement-sync';
import { audioInput } from './audio-input.svelte';
import { allocateCaptureRing, type CaptureRingPlacement } from './capture-ring';
import { DecodeClient, MissingAudioError } from './decode-client';
import { extensionOf } from './decode-protocol';
import type { DecodedAudio } from './decoder';
import { createEngineMemory } from './engine-loader';
import { engineStore } from './engine-store.svelte';
import { metronome } from './metronome.svelte';
import { opfsAvailable } from './opfs';
import type { RenderAsset } from './render-protocol';
import { SampleBank } from './sample-bank';
import { freeLane, type TakeClip } from './take-window';
import { TempoMap } from '../project/tempo';
import { METER_FLOATS } from './shared-engine';
import type { MonitorMode, TransportChannel } from './transport';

export type AssetState =
  { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };

const MONITOR_MODES: Record<TrackInput, MonitorMode> = { in1: 1, in2: 2, stereo: 3 };

/** A finished take, placed on the timeline: what `addRecordedTakes` turns into clips. */
export interface RecordedTake {
  assetId: string;
  trackId: string;
  name: string;
  channels: 1 | 2;
  sizeBytes: number;
  /**
   * Windows onto the file (`take-window.ts`): one, or one per loop pass
   * with its name (ADR-0015 §3), in the order they stack, the last on top.
   */
  clips: (TakeClip & { name?: string })[];
  dropout: boolean;
}

/** What the recorder Worker needs to find the capture ring. */
export interface RecordingTarget {
  memory: WebAssembly.Memory;
  shmPtr: number;
  projectId: string;
  sampleRate: number;
}

const NO_SYNC_PROBLEMS: SyncStatus = {
  tracksWithoutSlot: 0,
  clipsDropped: 0,
  notesDropped: 0,
  effectsDropped: 0,
};

class SessionAudio {
  /** Per asset id. Assets not in here haven't been seen yet. */
  assets = $state<Record<string, AssetState>>({});
  /**
   * Waveform peaks per asset id. `$state.raw`: the arrays are only ever
   * replaced, never mutated, so deep-proxying thousands of floats would be
   * pure overhead — reassigning the record is what triggers a redraw.
   */
  peaks = $state.raw<Record<string, Float32Array>>({});
  /** Imports in flight, for a busy indicator. */
  importing = $state(0);
  importError = $state<string | null>(null);
  syncStatus = $state<SyncStatus>(NO_SYNC_PROBLEMS);
  /** `false` on the MessagePort fallback: clips show, but can't play. */
  canPlay = $state(true);
  /**
   * Master then per-slot `{peak_l, peak_r}`, refreshed every frame. A plain
   * array, not state: meters redraw on their own animation frame, and
   * making 130 floats reactive at 60 Hz would re-render for nothing.
   */
  readonly meters = new Float32Array(METER_FLOATS);
  /** Assets recorded with a dropout this session, for a warning on their clips. */
  readonly dropouts = new SvelteSet<string>();

  /**
   * Where to download an asset this browser doesn't have: a URL, or null
   * if it isn't in the account either. Set by sync (ADR-0017 §4).
   */
  remoteAsset: ((projectId: string, assetId: string) => Promise<string | null>) | null = null;

  private memory: WebAssembly.Memory | null = null;
  private captureRing: CaptureRingPlacement | null = null;
  /** The transport whose control block has the capture ring written in. */
  private ringPlacedIn: TransportChannel | null = null;

  private project: Project | null = null;
  private client: DecodeClient | null = null;
  private bank: SampleBank | null = null;
  private sync: ArrangementSync | null = null;
  private readonly bufferIds = new Map<string, number>();
  private stopTicking: (() => void) | null = null;

  open(project: Project): void {
    this.close();
    this.project = project;
    const memory = createEngineMemory();
    this.memory = memory;
    // Allocated up front so it sits below clip audio and a full sample
    // memory can't stop a recording.
    this.captureRing = memory ? allocateCaptureRing(memory, project.sampleRate) : null;
    this.bank = new SampleBank(memory);
    this.sync = new ArrangementSync(this.bank);
    this.canPlay = this.bank.canPlay;
    engineStore.configure({ memory, sampleRate: project.sampleRate });
    this.stopTicking = engineStore.onTick(this.tick);

    if (!opfsAvailable()) {
      for (const asset of project.assets) {
        this.setAsset(asset.id, { status: 'error', message: 'this browser has no file storage' });
      }
      return;
    }
    this.client = new DecodeClient();
    for (const asset of project.assets) void this.load(asset);
    // The project was pruned on open (sessionStore), so any other file is
    // left over from a deleted clip or an import that was never saved.
    void this.client
      .collectGarbage(
        project.id,
        project.assets.map((a) => a.id),
      )
      .catch(() => {}); // best effort: a leftover file only costs space
  }

  close(): void {
    this.stopTicking?.();
    this.stopTicking = null;
    this.client?.terminate();
    this.client = null;
    this.project = null;
    this.bank = null;
    this.sync = null;
    this.memory = null;
    this.captureRing = null;
    this.ringPlacedIn = null;
    this.bufferIds.clear();
    this.dropouts.clear();
    armedTracks.clear();
    this.assets = {};
    this.peaks = {};
    this.importing = 0;
    this.importError = null;
    this.syncStatus = NO_SYNC_PROBLEMS;
    this.meters.fill(0);
    // Drops the memory with the engine that runs in it.
    engineStore.configure({});
  }

  /**
   * Where the running engine's capture ring is, or `null` when recording
   * can't work: no session, the MessagePort fallback, or no engine yet.
   */
  recordingTarget(): RecordingTarget | null {
    const transport = engineStore.transport;
    if (!this.project || !this.memory || !transport?.shared || transport !== this.ringPlacedIn) {
      return null;
    }
    return {
      memory: this.memory,
      shmPtr: transport.shared.byteOffset,
      projectId: this.project.id,
      sampleRate: this.project.sampleRate,
    };
  }

  /**
   * Loads finished takes like imports and adds them as one undo step.
   * Takes that fail to load are left out and reported.
   */
  async addRecordedTakes(takes: RecordedTake[]): Promise<void> {
    const project = this.project;
    const client = this.client;
    if (!project || !client || takes.length === 0) return;
    const map = TempoMap.of(project);
    const edits: Take[] = [];
    const failed: string[] = [];
    for (const take of takes) {
      try {
        const audio = await client.load(project.id, take.assetId, 'wav', project.sampleRate);
        if (this.project !== project) return;
        this.accept(take.assetId, audio);
        if (take.dropout) this.dropouts.add(take.assetId);
        // Each clip goes to the lowest lane with room (ADR-0015 §4),
        // counting the ones placed before it.
        const track = project.tracks.find((t) => t.id === take.trackId);
        const lanes = (track?.clips ?? []).map((c) => {
          const start = map.beatToFrame(c.startBeat, project.sampleRate);
          return { lane: c.lane, start, end: start + c.lengthFrames };
        });
        const clips = take.clips.map((placed) => {
          const end = placed.startFrame + placed.lengthFrames;
          const lane = freeLane(lanes, placed.startFrame, end);
          lanes.push({ lane, start: placed.startFrame, end });
          return {
            id: crypto.randomUUID(),
            assetId: take.assetId,
            startBeat: map.frameToBeat(placed.startFrame, project.sampleRate),
            offsetFrames: placed.offsetFrames,
            lengthFrames: Math.min(placed.lengthFrames, audio.frames - placed.offsetFrames),
            ...(placed.name === undefined ? {} : { name: placed.name }),
            muted: false,
            lane,
            ...CLIP_LEVEL_DEFAULTS,
          };
        });
        edits.push({
          trackId: take.trackId,
          asset: {
            id: take.assetId,
            name: take.name,
            fileName: `${take.name}.wav`,
            mimeType: 'audio/wav',
            sizeBytes: take.sizeBytes,
            sourceSampleRate: project.sampleRate,
            channels: audio.channels,
            frames: audio.frames,
          },
          clips,
        });
      } catch (error) {
        if (this.project !== project) return;
        failed.push(`${take.name}: ${message(error)}`);
      }
    }
    // A track deleted while recording loses its take (its file is cleaned
    // up on the next open).
    const live = edits.filter((t) => project.tracks.some((track) => track.id === t.trackId));
    if (live.length > 0) sessionStore.apply(recordTakes(live));
    if (failed.length > 0) this.importError = `Could not keep ${failed.join('; ')}`;
  }

  /**
   * Copies of the decoded audio of every asset `project`'s audio tracks
   * play, for the render Worker (ADR-0018 §5); the session keeps its own.
   * Throws while one is still loading or failed to, since the export would
   * be missing it.
   */
  renderAssets(project: Project): RenderAsset[] {
    if (!this.bank?.canPlay || !this.memory) {
      throw new Error('Exporting needs shared memory, which this page lacks.');
    }
    // Audio tracks only, and only their audio clips: a note clip references
    // no asset, and the engine has no table to play one from yet
    // (ADR-0019 §4).
    const used = new Set(
      project.tracks
        .filter((t) => t.kind === 'audio')
        .flatMap((t) => t.clips.filter(isAudioClip).map((c) => c.assetId)),
    );
    return [...used].map((id) => {
      const bufferId = this.bufferIds.get(id);
      if (bufferId === undefined) {
        const state = this.assets[id];
        const name = project.assets.find((a) => a.id === id)?.name ?? id;
        throw new Error(
          state?.status === 'error'
            ? `${name} could not be loaded: ${state.message}`
            : `${name} is still loading.`,
        );
      }
      const entry = this.bank!.entry(bufferId);
      // `slice` copies into a new, unshared buffer, which can be transferred.
      const pcm = new Float32Array(
        this.memory!.buffer,
        entry.byteOffset,
        entry.frames * entry.channels,
      ).slice();
      return { id, channels: entry.channels, pcm };
    });
  }

  /** The engine slot playing `trackId`, for its meter. */
  slotOf(trackId: string): number | undefined {
    return this.sync?.slotOf(trackId);
  }

  /**
   * Imports `file` onto an audio track as a new clip starting at
   * `startBeat` (quarter notes). The clip and its asset land as one undo step once the
   * file has decoded and its bytes are stored.
   */
  async importFile(file: File, trackId: string, startBeat: number): Promise<void> {
    const project = this.project;
    const client = this.client;
    if (!project || !client) {
      this.importError = 'Importing audio needs file storage, which this browser lacks.';
      return;
    }
    this.importing += 1;
    this.importError = null;
    const assetId = crypto.randomUUID();
    const extension = extensionOf(file.name);
    try {
      const audio = await client.import(project.id, assetId, file, extension, project.sampleRate);
      if (this.project !== project) return; // session closed meanwhile
      this.accept(assetId, audio);
      const asset: Asset = {
        id: assetId,
        name: file.name.replace(/\.[^.]+$/, '') || file.name,
        fileName: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        sourceSampleRate: audio.sourceSampleRate,
        channels: audio.channels,
        frames: audio.frames,
      };
      sessionStore.apply(
        importClip(asset, trackId, {
          id: crypto.randomUUID(),
          assetId,
          startBeat: Math.max(0, startBeat),
          offsetFrames: 0,
          lengthFrames: audio.frames,
          muted: false,
          lane: 0,
          ...CLIP_LEVEL_DEFAULTS,
        }),
      );
    } catch (error) {
      if (this.project !== project) return;
      this.importError = `Could not import ${file.name}: ${message(error)}`;
    } finally {
      if (this.project === project) this.importing -= 1;
    }
  }

  private async load(asset: Asset): Promise<void> {
    const project = this.project;
    const client = this.client;
    if (!project || !client) return;
    this.setAsset(asset.id, { status: 'loading' });
    const extension = extensionOf(asset.fileName);
    try {
      let audio: DecodedAudio;
      try {
        audio = await client.load(project.id, asset.id, extension, project.sampleRate);
      } catch (error) {
        // Imported in another browser: fetch it from the account, if it's there.
        const url =
          error instanceof MissingAudioError && this.remoteAsset
            ? await this.remoteAsset(project.id, asset.id)
            : null;
        if (!url) throw error;
        audio = await client.load(project.id, asset.id, extension, project.sampleRate, url);
      }
      if (this.project !== project) return;
      this.accept(asset.id, audio);
    } catch (error) {
      if (this.project !== project) return;
      this.setAsset(asset.id, { status: 'error', message: message(error) });
    }
  }

  /** Uploads decoded audio (when the engine can play it) and keeps its waveform. */
  private accept(assetId: string, audio: DecodedAudio): void {
    this.peaks = { ...this.peaks, [assetId]: audio.peaks };
    // SampleMemoryFullError propagates: an import reports it, a load marks
    // the asset as failed.
    if (this.bank?.canPlay)
      this.bufferIds.set(assetId, this.bank.upload(audio.pcm, audio.channels));
    this.setAsset(assetId, { status: 'ready' });
  }

  private setAsset(id: string, state: AssetState): void {
    this.assets[id] = state;
  }

  // Arrow function: handed to engineStore.onTick as a bare callback.
  private tick = (transport: TransportChannel): void => {
    const project = sessionStore.project;
    if (!this.sync || !project || project !== this.project || !isSyncTarget(transport)) return;
    if (transport !== this.ringPlacedIn && this.captureRing) {
      transport.shared.setCaptureRing(this.captureRing.byteOffset, this.captureRing.capacity);
      this.ringPlacedIn = transport;
    }
    const status = this.sync.sync(
      project,
      transport,
      engineStore.telemetry.arrangementGeneration,
      (assetId) => this.bufferIds.get(assetId),
      monitorOf,
      silencedTracks,
    );
    if (
      status.tracksWithoutSlot !== this.syncStatus.tracksWithoutSlot ||
      status.clipsDropped !== this.syncStatus.clipsDropped ||
      status.notesDropped !== this.syncStatus.notesDropped ||
      status.effectsDropped !== this.syncStatus.effectsDropped
    ) {
      this.syncStatus = status;
    }
    transport.shared.readMeters(this.meters);
  };
}

/** Monitoring is heard only while a track is armed and the input is open (ADR-0012 §6). */
function monitorOf(track: Track): MonitorMode {
  if (!track.monitor || !audioInput.isOpen || !armedTracks.has(track.id)) return 0;
  // The measurement's clicks come back through the input; monitored, they'd feed back.
  if (metronome.calibrating) return 0;
  return MONITOR_MODES[track.input];
}

/** A transport with shared memory is a sync target as it is — and stays the same object across frames, which the sync relies on. */
function isSyncTarget(
  transport: TransportChannel,
): transport is TransportChannel & ArrangementTarget {
  return transport.shared !== null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const sessionAudio = new SessionAudio();

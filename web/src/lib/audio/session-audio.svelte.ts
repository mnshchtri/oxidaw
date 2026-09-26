// The open session's audio (ADR-0009): decodes its assets into the
// engine's shared memory, imports new files, keeps the engine's
// arrangement in step with the project, and reads the meters. One
// module-level instance beside sessionStore and engineStore.
//
// Lifecycle: `open()` when a project is ready, `close()` when the session
// view goes away. `open()` hands the engine store this session's memory
// and sample rate, so the engine started by the first Play already holds
// the decoded audio and runs at the project rate.

import { importClip } from '../project/edits';
import type { Asset, Project } from '../project/model';
import { sessionStore } from '../project/session-store.svelte';
import { ArrangementSync, type ArrangementTarget, type SyncStatus } from './arrangement-sync';
import { DecodeClient } from './decode-client';
import { extensionOf } from './decode-protocol';
import type { DecodedAudio } from './decoder';
import { createEngineMemory } from './engine-loader';
import { engineStore } from './engine-store.svelte';
import { opfsAvailable } from './opfs';
import { SampleBank } from './sample-bank';
import { METER_FLOATS } from './shared-engine';
import type { TransportChannel } from './transport';

export type AssetState =
  { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };

const NO_SYNC_PROBLEMS: SyncStatus = { tracksWithoutSlot: 0, clipsDropped: 0, effectsDropped: 0 };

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
    this.bufferIds.clear();
    this.assets = {};
    this.peaks = {};
    this.importing = 0;
    this.importError = null;
    this.syncStatus = NO_SYNC_PROBLEMS;
    this.meters.fill(0);
    // Drops the memory with the engine that runs in it.
    engineStore.configure({});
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
    try {
      const audio = await client.load(
        project.id,
        asset.id,
        extensionOf(asset.fileName),
        project.sampleRate,
      );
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
    const status = this.sync.sync(
      project,
      transport,
      engineStore.telemetry.arrangementGeneration,
      (assetId) => this.bufferIds.get(assetId),
    );
    if (
      status.tracksWithoutSlot !== this.syncStatus.tracksWithoutSlot ||
      status.clipsDropped !== this.syncStatus.clipsDropped ||
      status.effectsDropped !== this.syncStatus.effectsDropped
    ) {
      this.syncStatus = status;
    }
    transport.shared.readMeters(this.meters);
  };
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

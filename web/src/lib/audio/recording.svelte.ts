// Recording (ADR-0012 §4–§6): arming tracks, and the record/stop sequence
// that ties the engine's capture, the recorder Worker and the new clips
// together. One module-level instance, like the other stores.
//
// Record: engine running, input connected and capture ring placed → the
// Worker opens a file per armed track and skips stale records →
// `CMD_CAPTURE` on → play, after a bar of clicks when the count-in is on
// (ADR-0014 §2; the engine marks the count-in's records stopped, so the
// takes start at the playhead). Stop: capture off and pause → wait until the
// engine has run two more blocks (so its last record is in the ring) →
// the Worker drains and finishes the files → the takes load as clips,
// moved earlier by the latency estimate, in one undo step.
//
// Punch (ADR-0015 §3, Punch on and Loop off): play from a bar before
// punch-in (or earlier, from the playhead), record the whole time, keep
// only `[in, out]` as the clip, and stop a bar after punch-out.
//
// Loop recording (Loop on): play from the playhead (or the loop start, if
// the playhead is past the region) and record until Stop. The Worker
// writes one file and reports where each pass through the region is in
// it; every pass becomes a clip on its own take lane, the last on top.

import { nextTakeName } from '../project/edits';
import { TempoMap } from '../project/tempo';
import { sessionStore } from '../project/session-store.svelte';
import { armedTracks, silencedTracks } from './armed.svelte';
import { audioInput } from './audio-input.svelte';
import { engineStore } from './engine-store.svelte';
import { metronome } from './metronome.svelte';
import { RecorderClient } from './recorder-client';
import type { TakeRequest, TakeResult } from './recorder-protocol';
import { sessionAudio, type RecordedTake } from './session-audio.svelte';
import { loopTakeClips, takeClip, type TakeClip } from './take-window';
import { blocksPassed, until } from './wait';

export type RecordingState = 'idle' | 'starting' | 'recording' | 'stopping';

/** Timeline frames, `endFrame` exclusive. */
interface FrameRange {
  startFrame: number;
  endFrame: number;
}

/** How the takes become clips (ADR-0015 §3). */
type Mode =
  | { kind: 'plain' }
  | { kind: 'punch'; window: FrameRange }
  /** `minLastFrames`: a bar, the shortest unfinished last pass that's kept. */
  | { kind: 'loop'; region: FrameRange; minLastFrames: number };

interface PendingTake {
  assetId: string;
  trackId: string;
  name: string;
}

class Recording {
  state = $state<RecordingState>('idle');
  error = $state<string | null>(null);

  private client: RecorderClient | null = null;
  private takes: PendingTake[] = [];
  /** Frames the takes move earlier, fixed when the recording starts. */
  private compensationFrames = 0;
  private mode: Mode = { kind: 'plain' };
  /** Unsubscribes the punch take's auto-stop. */
  private stopWatch: (() => void) | null = null;

  constructor() {
    audioInput.onLost(() => {
      if (this.state === 'recording') void this.stop();
      armedTracks.clear();
    });
  }

  get active(): boolean {
    return this.state !== 'idle';
  }

  /** Why Record is disabled, or `null` when it isn't. */
  get blockedReason(): string | null {
    if (!sessionAudio.canPlay)
      return 'Recording needs cross-origin isolation (see the Engine panel)';
    if (metronome.calibrating) return 'Measuring the input latency…';
    if (armedTracks.size === 0) return 'Arm a track to record';
    if (!audioInput.isOpen) return audioInput.error ?? 'The audio input isn’t open';
    return null;
  }

  /**
   * Arms or disarms an audio track. Arming the first track opens the input,
   * so call this from a click handler: it starts the engine and asks for
   * the microphone permission. Disarming the last one releases the input.
   */
  async toggleArm(trackId: string): Promise<void> {
    if (armedTracks.has(trackId)) {
      if (this.active) return; // the take's tracks are fixed while recording
      armedTracks.delete(trackId);
      if (armedTracks.size === 0) audioInput.close();
      return;
    }
    if (this.active) return;
    this.error = null;
    armedTracks.add(trackId);
    // Before any await: the AudioContext must be created inside the gesture.
    const started = engineStore.start();
    const opened = await audioInput.open();
    await started;
    if (!opened) armedTracks.delete(trackId);
  }

  /** Starts recording every armed track from the playhead. Call from a click handler. */
  async record(): Promise<void> {
    if (this.active || this.blockedReason) return;
    const project = sessionStore.project;
    if (!project) return;
    this.state = 'starting';
    this.error = null;
    const started = engineStore.start(); // inside the gesture, as for arming
    try {
      await started;
      const target = await until(() => sessionAudio.recordingTarget());
      await until(() => audioInput.connected || null);
      const tracks = project.tracks.filter((t) => t.kind === 'audio' && armedTracks.has(t.id));
      if (tracks.length === 0) throw new Error('no armed track is left');
      this.takes = tracks.map((track) => ({
        assetId: crypto.randomUUID(),
        trackId: track.id,
        name: nextTakeName(project, track.name),
      }));
      const requests: TakeRequest[] = tracks.map((track, i) => ({
        assetId: this.takes[i].assetId,
        channels: track.input,
      }));
      this.client ??= new RecorderClient();
      await this.client.start(
        target.memory,
        target.shmPtr,
        target.projectId,
        target.sampleRate,
        requests,
      );
      this.compensationFrames = Math.round((audioInput.latency()?.total ?? 0) * target.sampleRate);
      const transport = engineStore.transport;
      if (!transport?.setCapture(true)) throw new Error('the engine’s command queue is full');
      const tempo = TempoMap.of(project);
      let playhead = transport.getTelemetry().playheadFrames;
      const rate = target.sampleRate;
      const loop = project.loop;
      const region = loop && {
        startFrame: tempo.beatToFrame(loop.startBeat, rate),
        endFrame: tempo.beatToFrame(loop.endBeat, rate),
      };
      if (loop && region && project.loopEnabled) {
        if (playhead >= region.endFrame) {
          playhead = region.startFrame;
          engineStore.seek(playhead);
        }
        const minLastFrames = tempo.countInFrames(loop.startBeat, rate);
        this.mode = { kind: 'loop', region, minLastFrames };
        for (const track of tracks) silencedTracks.add(track.id);
      } else if (loop && region && project.punchEnabled) {
        const preRoll = tempo.countInFrames(loop.startBeat, rate);
        playhead = Math.max(0, Math.min(playhead, region.startFrame - preRoll));
        engineStore.seek(playhead);
        const stopAt = region.endFrame + tempo.countInFrames(loop.endBeat, rate);
        // Telemetry can still show the playhead from before the seek, so
        // it must be seen before `stopAt` once before it counts as past it.
        let seekSeen = false;
        this.stopWatch = engineStore.onTick((t) => {
          const at = t.getTelemetry().playheadFrames;
          if (at < stopAt) seekSeen = true;
          else if (seekSeen && this.state === 'recording') void this.stop();
        });
        this.mode = { kind: 'punch', window: region };
        for (const track of tracks) silencedTracks.add(track.id);
      }
      let countIn = 0;
      if (metronome.countIn) {
        countIn = tempo.countInFrames(tempo.frameToBeat(playhead, rate), rate);
      }
      await engineStore.playSession(countIn);
      this.state = 'recording';
    } catch (error) {
      this.error = `Could not start recording: ${message(error)}`;
      engineStore.transport?.setCapture(false);
      await this.client?.stop().catch(() => []);
      this.takes = [];
      this.resetMode();
      this.state = 'idle';
    }
  }

  /** Stops recording and playback, and adds the takes. */
  async stop(): Promise<void> {
    if (this.state !== 'recording' || !this.client) return;
    this.state = 'stopping';
    this.stopWatch?.();
    this.stopWatch = null;
    const transport = engineStore.transport;
    try {
      transport?.setCapture(false);
      engineStore.pauseSession();
      if (transport) await blocksPassed(transport.getTelemetry.bind(transport), 2);
      const results = await this.client.stop();
      const byAsset = new Map(this.takes.map((t) => [t.assetId, t]));
      const recorded: RecordedTake[] = [];
      for (const result of results) {
        const take = byAsset.get(result.assetId);
        if (!take || result.startFrame === null || result.frames === 0) continue;
        // Nothing to keep (stopped before punch-in, or in the pre-roll):
        // the file is cleaned up on the next open, like any asset without a clip.
        const clips = this.clipsOf(result, take.name);
        if (clips.length === 0) continue;
        recorded.push({
          ...take,
          channels: result.channels,
          sizeBytes: result.sizeBytes,
          clips,
          dropout: result.dropout,
        });
      }
      await sessionAudio.addRecordedTakes(recorded);
      if (recorded.some((t) => t.dropout)) {
        this.error =
          'Audio was lost during the take (the browser fell behind); gaps were filled with silence.';
      }
    } catch (error) {
      this.error = `Recording failed: ${message(error)}`;
    } finally {
      this.takes = [];
      this.resetMode();
      this.state = 'idle';
    }
  }

  /** Where a finished take's clips go, for the recording's mode. */
  private clipsOf(result: TakeResult, name: string): (TakeClip & { name?: string })[] {
    const mode = this.mode;
    const startFrame = result.startFrame! - this.compensationFrames;
    switch (mode.kind) {
      case 'plain':
        return [takeClip(startFrame, result.frames)];
      case 'punch':
        if (startFrame + result.frames <= mode.window.startFrame) return [];
        return [takeClip(startFrame, result.frames, mode.window)];
      case 'loop': {
        // "Guitar take 3" → "take 3.1", "take 3.2", …
        const label = name.slice(name.lastIndexOf('take '));
        const clips = loopTakeClips(
          result.passes,
          result.frames,
          this.compensationFrames,
          mode.region,
          mode.minLastFrames,
        );
        return clips.map((clip, i) => ({ ...clip, name: `${label}.${i + 1}` }));
      }
    }
  }

  private resetMode(): void {
    this.stopWatch?.();
    this.stopWatch = null;
    this.mode = { kind: 'plain' };
    silencedTracks.clear();
  }

  /** The Record button and R: starts recording, or stops one in progress. */
  toggleRecord(): void {
    if (this.state === 'recording') void this.stop();
    else if (this.state === 'idle') void this.record();
  }

  /** Play/Pause and Space: stopping playback while recording stops the recording too. */
  togglePlay(): void {
    if (metronome.calibrating) return;
    if (this.state === 'recording') void this.stop();
    else if (this.state !== 'idle') return;
    else if (engineStore.playing) engineStore.pauseSession();
    else void engineStore.playSession();
  }

  /** Drops a recording in progress and disarms everything, for a closing session. */
  abort(): void {
    engineStore.transport?.setCapture(false);
    this.client?.terminate();
    this.client = null;
    this.takes = [];
    this.resetMode();
    this.state = 'idle';
    this.error = null;
    armedTracks.clear();
    audioInput.close();
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const recording = new Recording();

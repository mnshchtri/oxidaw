// Recording (ADR-0012 §4–§6): arming tracks, and the record/stop sequence
// that ties the engine's capture, the recorder Worker and the new clips
// together. One module-level instance, like the other stores.
//
// Record: engine running, input connected and capture ring placed → the
// Worker opens a file per armed track and skips stale records →
// `CMD_CAPTURE` on → play. Stop: capture off and pause → wait until the
// engine has run two more blocks (so its last record is in the ring) →
// the Worker drains and finishes the files → the takes load as clips,
// moved earlier by the latency estimate, in one undo step.

import { nextTakeName } from '../project/edits';
import { sessionStore } from '../project/session-store.svelte';
import { armedTracks } from './armed.svelte';
import { audioInput } from './audio-input.svelte';
import { engineStore } from './engine-store.svelte';
import { RecorderClient } from './recorder-client';
import type { TakeRequest } from './recorder-protocol';
import { sessionAudio, type RecordedTake } from './session-audio.svelte';

export type RecordingState = 'idle' | 'starting' | 'recording' | 'stopping';

/** How long to wait for the engine to start, place the ring and connect the input. */
const READY_TIMEOUT_MS = 3000;
/** How long to wait for the engine to apply capture-off; a suspended context never will. */
const DRAIN_TIMEOUT_MS = 250;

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
      await engineStore.playSession();
      this.state = 'recording';
    } catch (error) {
      this.error = `Could not start recording: ${message(error)}`;
      engineStore.transport?.setCapture(false);
      await this.client?.stop().catch(() => []);
      this.takes = [];
      this.state = 'idle';
    }
  }

  /** Stops recording and playback, and adds the takes. */
  async stop(): Promise<void> {
    if (this.state !== 'recording' || !this.client) return;
    this.state = 'stopping';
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
        recorded.push({
          ...take,
          channels: result.channels,
          sizeBytes: result.sizeBytes,
          startFrame: result.startFrame - this.compensationFrames,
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
      this.state = 'idle';
    }
  }

  /** The Record button and R: starts recording, or stops one in progress. */
  toggleRecord(): void {
    if (this.state === 'recording') void this.stop();
    else if (this.state === 'idle') void this.record();
  }

  /** Play/Pause and Space: stopping playback while recording stops the recording too. */
  togglePlay(): void {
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
    this.state = 'idle';
    this.error = null;
    armedTracks.clear();
    audioInput.close();
  }
}

/** Polls `get` until it returns something, or throws after `READY_TIMEOUT_MS`. */
async function until<T>(get: () => T | null): Promise<T> {
  const deadline = performance.now() + READY_TIMEOUT_MS;
  for (;;) {
    const value = get();
    if (value !== null) return value;
    if (performance.now() > deadline)
      throw new Error('the audio engine or input didn’t become ready');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Resolves once the engine has rendered `blocks` more blocks, or after `DRAIN_TIMEOUT_MS`. */
async function blocksPassed(
  telemetry: () => { blockCounter: number },
  blocks: number,
): Promise<void> {
  const from = telemetry().blockCounter;
  const deadline = performance.now() + DRAIN_TIMEOUT_MS;
  while ((telemetry().blockCounter - from) >>> 0 < blocks && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const recording = new Recording();

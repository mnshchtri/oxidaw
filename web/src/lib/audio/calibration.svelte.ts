// Loopback latency calibration (ADR-0014 §3): with an output wired back to
// an input, play eight clicks past the end of the song with capture on,
// find each one in the input, and store the round trip for the device and
// sample rate. It then replaces the estimate takes are moved by. "Check"
// repeats the measurement and reports how far takes would still be off.
//
// Measure: engine running, input connected, capture ring placed → the
// recorder Worker collects input in memory → the metronome is forced on
// and monitoring off → seek one bar past the last clip, capture on, play →
// once the last click's window has passed: capture off, stop, put the
// playhead back → detect the onsets.

import { sessionStore } from '../project/session-store.svelte';
import { clickFrames, TempoMap } from '../project/tempo';
import type { Project } from '../project/model';
import { audioInput } from './audio-input.svelte';
import { engineStore } from './engine-store.svelte';
import { metronome } from './metronome.svelte';
import { measureRoundTrip, ONSET_WINDOW_SECONDS, type RoundTrip } from './onset';
import { RecorderClient } from './recorder-client';
import { recording } from './recording.svelte';
import { sessionAudio } from './session-audio.svelte';
import { blocksPassed, until } from './wait';

/** Clicks per measurement. */
const CLICKS = 8;
/** Extra time allowed for the clicks to play before giving up on the engine. */
const PLAY_SLACK_MS = 2000;

export type CalibrationKind = 'measure' | 'check';

export interface CalibrationResult {
  kind: CalibrationKind;
  outcome: RoundTrip;
  sampleRate: number;
  /** For a check: the compensation in use while it ran, in seconds. */
  applied: number;
}

class LoopbackCalibration {
  running = $state<CalibrationKind | null>(null);
  result = $state.raw<CalibrationResult | null>(null);
  error = $state<string | null>(null);

  private client: RecorderClient | null = null;

  /** Why Measure is disabled, or `null` when it isn't. */
  get blockedReason(): string | null {
    if (!sessionAudio.canPlay) return 'Measuring needs cross-origin isolation';
    if (recording.active) return 'Recording';
    if (!audioInput.isOpen) return 'Open the input first';
    if (engineStore.transport && !engineStore.transport.input) return 'This engine has no input';
    return null;
  }

  /** Runs a measurement or a check. Call from a click handler: it may start the engine. */
  async run(kind: CalibrationKind): Promise<void> {
    if (this.running || this.blockedReason) return;
    const project = sessionStore.project;
    if (!project) return;
    this.running = kind;
    this.error = null;
    this.result = null;
    const started = engineStore.start(); // inside the gesture
    metronome.calibrating = true;
    let restore: number | null = null;
    try {
      await started;
      const target = await until(() => sessionAudio.recordingTarget());
      await until(() => audioInput.connected || null);
      const transport = engineStore.transport;
      if (!transport) throw new Error('the engine stopped');
      if (engineStore.playing) engineStore.pauseSession();
      restore = transport.getTelemetry().playheadFrames;

      const rate = target.sampleRate;
      const tempo = TempoMap.of(project);
      const songEnd = lastClipEnd(project, tempo, rate);
      const from = songEnd + tempo.countInFrames(tempo.frameToBeat(songEnd, rate), rate);
      const clicks = clickFrames(tempo.clickSegments(rate), from, CLICKS);
      if (clicks.length < CLICKS || clicks[CLICKS - 1] > 0xffff_ffff) {
        throw new Error('the song is too long to measure after its end');
      }
      const endFrame = clicks[CLICKS - 1] + Math.round(ONSET_WINDOW_SECONDS * rate);

      this.client ??= new RecorderClient();
      await this.client.calibrate(target.memory, target.shmPtr, endFrame - from + rate);
      // Two frames, so the metronome and monitoring changes have been sent.
      await frames(2);
      engineStore.seek(from);
      if (!transport.setCapture(true)) throw new Error('the engine’s command queue is full');
      await engineStore.playSession();
      const playMs = ((endFrame - from) / rate) * 1000 + PLAY_SLACK_MS;
      await until(
        () => (transport.getTelemetry().playheadFrames >= endFrame ? true : null),
        playMs,
        'the clicks didn’t finish playing',
      );
      transport.setCapture(false);
      engineStore.pauseSession();
      await blocksPassed(transport.getTelemetry.bind(transport), 2);
      const input = await this.client.stopCalibration();

      const applied = audioInput.latency()?.total ?? 0;
      const outcome: RoundTrip = input
        ? measureRoundTrip(input, clicks, rate)
        : { ok: false, reason: 'no-signal', found: 0, spreadFrames: null };
      if (kind === 'measure' && outcome.ok) audioInput.setCalibration(outcome.latencyFrames / rate);
      this.result = { kind, outcome, sampleRate: rate, applied };
    } catch (error) {
      this.error = `The measurement failed: ${error instanceof Error ? error.message : String(error)}`;
      engineStore.transport?.setCapture(false);
      if (engineStore.playing) engineStore.pauseSession();
      // The Worker may still be collecting; a fresh one starts clean.
      this.client?.terminate();
      this.client = null;
    } finally {
      if (restore !== null) engineStore.seek(restore);
      metronome.calibrating = false;
      this.running = null;
    }
  }
}

/** The frame where the last clip ends, or 0 for an empty song. */
function lastClipEnd(project: Project, tempo: TempoMap, sampleRate: number): number {
  let end = 0;
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      end = Math.max(end, tempo.beatToFrame(clip.startBeat, sampleRate) + clip.lengthFrames);
    }
  }
  return end;
}

function frames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (): void => {
      if (--count <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

export const calibration = new LoopbackCalibration();

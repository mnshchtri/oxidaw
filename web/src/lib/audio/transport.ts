// TransportChannel — the single interface engine-facing UI code talks to,
// regardless of whether the SharedArrayBuffer ring (ARCHITECTURE.md §10) or
// the MessagePort fallback (ADR-0002) is active underneath. This is the
// "single TransportChannel interface" ADR-0002's Consequences section calls
// for so engine-facing code doesn't care which transport is live.
//
// M1: a single test-tone voice (voiceId 0), frequency + gain, play/stop.
// M2 (ADR-0009): seek, per-track gain/pan, and — on the shared-memory path
// only — the arrangement tables and meters through `shared`. R2 (ADR-0014):
// count-in and metronome.

import type { InputPort } from './input-graph';
import type { SharedEngineView } from './shared-engine';
import type { TelemetrySnapshot } from './telemetry';

export type TransportKind = 'shared-array-buffer' | 'message-port';

/** What `CMD_TRACK_MONITOR` mixes into a track: 0 off, 1 input 1, 2 input 2, 3 both as a stereo pair. */
export type MonitorMode = 0 | 1 | 2 | 3;

export interface TransportChannel {
  readonly kind: TransportKind;

  /** Hz, clamped to [20, 20000] by the transport before it leaves the UI thread (§10.5). */
  setFrequency(voiceId: number, hz: number): void;
  /** Linear amplitude in [0, 1] — callers with a dB UI control must convert first (see `dbToLinear` in layout.ts). */
  setGain(voiceId: number, linearGain: number): void;
  /** `countInFrames` (Record only, ADR-0014 §2): clicks for that long, playhead held, before the song starts. Ignored while playing. */
  play(countInFrames?: number): void;
  stop(): void;
  /** Moves the playhead to timeline frame `frame`. */
  seek(frame: number): void;
  /** Linear gain for a track slot, mute/solo already folded in. */
  setTrackGain(slot: number, linearGain: number): void;
  setTrackPan(slot: number, pan: number): void;
  /** Push `CMD_ARRANGEMENT_SWAP(generation)` once table `generation & 1` is written through `shared`. */
  swapArrangement(generation: number): void;
  /** `CMD_EFFECT_PARAM`; `false` if the command was dropped (ring full), so the caller retries. */
  setEffectParam(slot: number, param: number, value: number): boolean;
  /** `CMD_EFFECT_ENABLED`; `false` if the command was dropped. */
  setEffectEnabled(slot: number, enabled: boolean): boolean;
  /** `CMD_CAPTURE` (ADR-0012); `false` if the command was dropped. */
  setCapture(on: boolean): boolean;
  /** `CMD_TRACK_MONITOR`; `false` if the command was dropped. */
  setTrackMonitor(slot: number, mode: MonitorMode): boolean;
  /** `CMD_NOTE_ON` (ADR-0019 §3): a live note on track `slot`, held until `noteOff`; `false` if dropped. */
  noteOn(slot: number, pitch: number, velocity: number): boolean;
  /** `CMD_NOTE_OFF`: release the live notes of `pitch` on track `slot`. */
  noteOff(slot: number, pitch: number): boolean;
  /** `CMD_METRONOME` (ADR-0014 §1): the grid click while the transport runs; `false` if the command was dropped. */
  setMetronome(on: boolean): boolean;
  /** `CMD_METRONOME_GAIN`: linear, [0, 1]; `false` if the command was dropped. */
  setMetronomeGain(linearGain: number): boolean;

  /** Buffer/arrangement tables and meters; `null` on the MessagePort fallback, which can't play clips. */
  readonly shared: SharedEngineView | null;
  /** Where an audio input connects to the engine; `null` on the MessagePort fallback, which can't record. */
  readonly input: InputPort | null;

  /** Latest telemetry snapshot. Cheap to call every rAF tick — never blocks (§10.6 / ADR-0002). */
  getTelemetry(): TelemetrySnapshot;

  /** Tears down the underlying AudioContext/worklet node/port. */
  close(): Promise<void>;
}

export const SILENT_TELEMETRY: TelemetrySnapshot = {
  statusFlags: 0,
  engineReady: false,
  playing: false,
  overflowSeen: false,
  outputClipped: false,
  countingIn: false,
  playheadFrames: 0,
  peak: [0, 0],
  rms: [0, 0],
  blockCounter: 0,
  appliedCommandCount: 0,
  overflowObservedCount: 0,
  arrangementGeneration: 0,
  fresh: false,
};

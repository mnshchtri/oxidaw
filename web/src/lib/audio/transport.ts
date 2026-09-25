// TransportChannel — the single interface engine-facing UI code talks to,
// regardless of whether the SharedArrayBuffer ring (ARCHITECTURE.md §10) or
// the MessagePort fallback (ADR-0002) is active underneath. This is the
// "single TransportChannel interface" ADR-0002's Consequences section calls
// for so engine-facing code doesn't care which transport is live.
//
// M1 scope: a single voice (voiceId 0), frequency + gain only, play/stop.
// Multi-voice/graph commands are M2+ (§10.5 reserves tag ranges for them).

import type { TelemetrySnapshot } from './telemetry';

export type TransportKind = 'shared-array-buffer' | 'message-port';

export interface TransportChannel {
  readonly kind: TransportKind;

  /** Hz, clamped to [20, 20000] by the transport before it leaves the UI thread (§10.5). */
  setFrequency(voiceId: number, hz: number): void;
  /** Linear amplitude in [0, 1] — callers with a dB UI control must convert first (see `dbToLinear` in layout.ts). */
  setGain(voiceId: number, linearGain: number): void;
  play(): void;
  stop(): void;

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
  playheadFrames: 0,
  peak: [0, 0],
  rms: [0, 0],
  blockCounter: 0,
  appliedCommandCount: 0,
  overflowObservedCount: 0,
  fresh: false,
};

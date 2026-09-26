// Telemetry seqlock reader — UI thread side of ARCHITECTURE.md §10.6.
//
// Single writer (the audio thread, once per block), many conceptual readers
// but in practice exactly one (the UI's rAF loop). Latest-value-wins: the UI
// never needs meter history, only whatever is current (§10.6).

import {
  StatusFlag,
  TELEMETRY_FIELD_OFFSET,
  TELEMETRY_OFFSET,
  TELEMETRY_READ_MAX_RETRIES,
} from './layout';

export interface TelemetrySnapshot {
  statusFlags: number;
  engineReady: boolean;
  playing: boolean;
  overflowSeen: boolean;
  outputClipped: boolean;
  /** v5: a count-in is playing, with the playhead held (ADR-0014 §2). */
  countingIn: boolean;
  /** Recombined 64-bit playhead sample position (`hi * 2**32 + lo`), safe up to 2^53 frames (~6800 years at 384kHz — plenty). */
  playheadFrames: number;
  peak: [number, number];
  rms: [number, number];
  blockCounter: number;
  appliedCommandCount: number;
  overflowObservedCount: number;
  /** Last arrangement generation the engine switched to (layout v2; always 0 from the v1 fallback stub). */
  arrangementGeneration: number;
  /**
   * `false` when every read attempt hit a torn write within the retry
   * budget and the reader fell back to the previous frame's values (§10.6:
   * "Bounded retries (4), then reuse the previous frame's values"). This is
   * exposed so callers/tests can tell a genuinely stale read apart from a
   * fresh one, without the seqlock protocol itself needing to care.
   */
  fresh: boolean;
}

const STALE_SNAPSHOT: TelemetrySnapshot = {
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

/**
 * Reads the §10.6 telemetry block out of the shared control block.
 *
 * `controlBlock` must be a view whose byte 0 is the control block base
 * (`oxidaw_shm_ptr()`). Normally a `SharedArrayBuffer` (`SabTransport`).
 * Also accepts a plain `ArrayBuffer` — `Atomics` is defined on non-shared
 * buffers too (ES2021+) — which lets `oxidaw-processor.ts` reuse this class
 * to read its own private telemetry block in MessagePort-fallback mode,
 * before relaying a throttled snapshot out over the port.
 */
export class TelemetryReader {
  private readonly i32: Int32Array;
  private readonly u32: Uint32Array;
  private readonly f32: Float32Array;
  private readonly base: number; // word index of the telemetry block's byte 0.

  private previous: TelemetrySnapshot = STALE_SNAPSHOT;

  constructor(controlBlock: SharedArrayBuffer | ArrayBuffer, byteOffset = 0) {
    this.i32 = new Int32Array(controlBlock, byteOffset);
    this.u32 = new Uint32Array(controlBlock, byteOffset);
    this.f32 = new Float32Array(controlBlock, byteOffset);
    this.base = TELEMETRY_OFFSET / 4;
  }

  private get seqWord(): number {
    return this.base + TELEMETRY_FIELD_OFFSET.SEQ / 4;
  }

  /** One seqlock-guarded read attempt. Returns `null` if it observed a write in progress or a torn write (seq changed across the read). */
  private tryRead(): TelemetrySnapshot | null {
    const seqBefore = Atomics.load(this.i32, this.seqWord) >>> 0;
    if ((seqBefore & 1) === 1) return null; // write in progress

    const statusFlags = this.u32[this.base + TELEMETRY_FIELD_OFFSET.STATUS_FLAGS / 4];
    const lo = this.u32[this.base + TELEMETRY_FIELD_OFFSET.PLAYHEAD_LO / 4];
    const hi = this.u32[this.base + TELEMETRY_FIELD_OFFSET.PLAYHEAD_HI / 4];
    const peak0 = this.f32[this.base + TELEMETRY_FIELD_OFFSET.PEAK_0 / 4];
    const peak1 = this.f32[this.base + TELEMETRY_FIELD_OFFSET.PEAK_1 / 4];
    const rms0 = this.f32[this.base + TELEMETRY_FIELD_OFFSET.RMS_0 / 4];
    const rms1 = this.f32[this.base + TELEMETRY_FIELD_OFFSET.RMS_1 / 4];
    const blockCounter = this.u32[this.base + TELEMETRY_FIELD_OFFSET.BLOCK_COUNTER / 4];
    const appliedCommandCount =
      this.u32[this.base + TELEMETRY_FIELD_OFFSET.APPLIED_COMMAND_COUNT / 4];
    const overflowObservedCount =
      this.u32[this.base + TELEMETRY_FIELD_OFFSET.OVERFLOW_OBSERVED_COUNT / 4];
    const arrangementGeneration =
      this.u32[this.base + TELEMETRY_FIELD_OFFSET.ARRANGEMENT_GENERATION / 4];

    const seqAfter = Atomics.load(this.i32, this.seqWord) >>> 0;
    if (seqAfter !== seqBefore) return null; // torn: writer completed (or started another write) mid-read

    return {
      statusFlags,
      engineReady: (statusFlags & StatusFlag.ENGINE_READY) !== 0,
      playing: (statusFlags & StatusFlag.PLAYING) !== 0,
      overflowSeen: (statusFlags & StatusFlag.COMMAND_RING_OVERFLOW_SEEN) !== 0,
      outputClipped: (statusFlags & StatusFlag.OUTPUT_CLIPPED) !== 0,
      countingIn: (statusFlags & StatusFlag.COUNTING_IN) !== 0,
      // `hi * 2**32 + lo`, per §10.6 — recombined only inside a successful (non-torn) read.
      playheadFrames: hi * 2 ** 32 + lo,
      peak: [peak0, peak1],
      rms: [rms0, rms1],
      blockCounter,
      appliedCommandCount,
      overflowObservedCount,
      arrangementGeneration,
      fresh: true,
    };
  }

  /** Read the latest telemetry snapshot, retrying up to `TELEMETRY_READ_MAX_RETRIES` times on a torn read, then reusing the previous frame's values (§10.6 — the UI thread must never spin unboundedly or call `Atomics.wait`). */
  read(): TelemetrySnapshot {
    for (let attempt = 0; attempt < TELEMETRY_READ_MAX_RETRIES; attempt++) {
      const snapshot = this.tryRead();
      if (snapshot !== null) {
        this.previous = snapshot;
        return snapshot;
      }
    }
    // Reuse the previous frame's values, but mark this particular read stale
    // so callers can distinguish "still the same tone" from "we actually
    // failed to read this tick".
    return { ...this.previous, fresh: false };
  }
}

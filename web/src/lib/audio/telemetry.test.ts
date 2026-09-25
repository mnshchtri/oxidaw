import { describe, expect, it } from 'vitest';
import { TelemetryReader } from './telemetry';
import { OXIDAW_SHM_BYTES, StatusFlag, TELEMETRY_FIELD_OFFSET, TELEMETRY_OFFSET } from './layout';

// Hand-rolled §10.6 writer, standing in for the audio thread — there is no
// TS-side writer in the real system (the real writer is the WASM engine).

interface FakeTelemetry {
  statusFlags?: number;
  playheadFrames?: number;
  peak?: [number, number];
  rms?: [number, number];
  blockCounter?: number;
  appliedCommandCount?: number;
  overflowObservedCount?: number;
  arrangementGeneration?: number;
}

function makeControlBlock(): SharedArrayBuffer {
  return new SharedArrayBuffer(OXIDAW_SHM_BYTES);
}

function writeTelemetry(sab: SharedArrayBuffer, t: FakeTelemetry): void {
  const i32 = new Int32Array(sab);
  const u32 = new Uint32Array(sab);
  const f32 = new Float32Array(sab);
  const base = TELEMETRY_OFFSET / 4;
  const seqWord = base + TELEMETRY_FIELD_OFFSET.SEQ / 4;

  const seq = Atomics.load(i32, seqWord) >>> 0;
  Atomics.store(i32, seqWord, (seq + 1) >>> 0); // odd: write in progress

  u32[base + TELEMETRY_FIELD_OFFSET.STATUS_FLAGS / 4] = t.statusFlags ?? StatusFlag.ENGINE_READY;
  const frames = t.playheadFrames ?? 0;
  u32[base + TELEMETRY_FIELD_OFFSET.PLAYHEAD_LO / 4] = frames >>> 0;
  u32[base + TELEMETRY_FIELD_OFFSET.PLAYHEAD_HI / 4] = Math.floor(frames / 2 ** 32);
  const [peak0, peak1] = t.peak ?? [0, 0];
  f32[base + TELEMETRY_FIELD_OFFSET.PEAK_0 / 4] = peak0;
  f32[base + TELEMETRY_FIELD_OFFSET.PEAK_1 / 4] = peak1;
  const [rms0, rms1] = t.rms ?? [0, 0];
  f32[base + TELEMETRY_FIELD_OFFSET.RMS_0 / 4] = rms0;
  f32[base + TELEMETRY_FIELD_OFFSET.RMS_1 / 4] = rms1;
  u32[base + TELEMETRY_FIELD_OFFSET.BLOCK_COUNTER / 4] = t.blockCounter ?? 0;
  u32[base + TELEMETRY_FIELD_OFFSET.APPLIED_COMMAND_COUNT / 4] = t.appliedCommandCount ?? 0;
  u32[base + TELEMETRY_FIELD_OFFSET.OVERFLOW_OBSERVED_COUNT / 4] = t.overflowObservedCount ?? 0;
  u32[base + TELEMETRY_FIELD_OFFSET.ARRANGEMENT_GENERATION / 4] = t.arrangementGeneration ?? 0;

  Atomics.store(i32, seqWord, (seq + 2) >>> 0); // even: stable again
}

describe('TelemetryReader', () => {
  it('reads a stable snapshot written by the seqlock protocol', () => {
    const sab = makeControlBlock();
    writeTelemetry(sab, {
      statusFlags: StatusFlag.ENGINE_READY | StatusFlag.PLAYING,
      playheadFrames: 12345,
      peak: [0.5, 0.6],
      rms: [0.1, 0.2],
      blockCounter: 7,
      appliedCommandCount: 3,
      overflowObservedCount: 0,
      arrangementGeneration: 9,
    });

    const reader = new TelemetryReader(sab);
    const snap = reader.read();

    expect(snap.fresh).toBe(true);
    expect(snap.engineReady).toBe(true);
    expect(snap.playing).toBe(true);
    expect(snap.overflowSeen).toBe(false);
    expect(snap.outputClipped).toBe(false);
    expect(snap.playheadFrames).toBe(12345);
    expect(snap.arrangementGeneration).toBe(9);
    expect(snap.peak[0]).toBeCloseTo(0.5, 5);
    expect(snap.peak[1]).toBeCloseTo(0.6, 5);
    expect(snap.rms[0]).toBeCloseTo(0.1, 5);
    expect(snap.rms[1]).toBeCloseTo(0.2, 5);
    expect(snap.blockCounter).toBe(7);
    expect(snap.appliedCommandCount).toBe(3);
  });

  it('decodes all status flag bits independently', () => {
    const sab = makeControlBlock();
    writeTelemetry(sab, {
      statusFlags:
        StatusFlag.ENGINE_READY | StatusFlag.COMMAND_RING_OVERFLOW_SEEN | StatusFlag.OUTPUT_CLIPPED,
    });
    const snap = new TelemetryReader(sab).read();
    expect(snap.engineReady).toBe(true);
    expect(snap.playing).toBe(false);
    expect(snap.overflowSeen).toBe(true);
    expect(snap.outputClipped).toBe(true);
  });

  it('recombines a 64-bit playhead from the lo/hi halves', () => {
    const sab = makeControlBlock();
    const bigFrames = 2 ** 32 + 42; // exercises the hi half being non-zero
    writeTelemetry(sab, { playheadFrames: bigFrames });
    const snap = new TelemetryReader(sab).read();
    expect(snap.playheadFrames).toBe(bigFrames);
  });

  it('reuses the previous frame when every retry lands on an odd (write-in-progress) seq', () => {
    const sab = makeControlBlock();
    writeTelemetry(sab, { blockCounter: 1, rms: [0.3, 0.3] });

    const reader = new TelemetryReader(sab);
    const first = reader.read();
    expect(first.fresh).toBe(true);
    expect(first.blockCounter).toBe(1);

    // Simulate a writer stuck mid-write (seq left odd).
    const i32 = new Int32Array(sab);
    const seqWord = TELEMETRY_OFFSET / 4 + TELEMETRY_FIELD_OFFSET.SEQ / 4;
    Atomics.store(i32, seqWord, (Atomics.load(i32, seqWord) | 1) >>> 0);

    const second = reader.read();
    expect(second.fresh).toBe(false);
    // Reused values from the last good read, not zeroed/garbage.
    expect(second.blockCounter).toBe(1);
    expect(second.rms[0]).toBeCloseTo(0.3, 5);
  });

  it('the very first read before any writer has run reports engineReady=false, not a torn/garbage read', () => {
    const sab = makeControlBlock();
    const reader = new TelemetryReader(sab);
    const snap = reader.read();
    expect(snap.fresh).toBe(true); // seq=0 is even/stable — a freshly-zeroed block is a valid (if uninitialized) read.
    expect(snap.engineReady).toBe(false);
    expect(snap.blockCounter).toBe(0);
  });
});

// Note: TelemetryReader is deliberately implemented using only Atomics.load
// and Atomics.store (never Atomics.wait, which would block the calling
// thread — fine on a dedicated worker, wrong on the main UI thread per
// ADR-0002). That is enforced by code review / the source in telemetry.ts
// rather than a runtime spy here, since monkey-patching the global `Atomics`
// object to assert a negative is more fragile than the thing it protects
// against.

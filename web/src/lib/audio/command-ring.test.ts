import { beforeEach, describe, expect, it } from 'vitest';
import { CommandRingProducer } from './command-ring';
import {
  CommandTag,
  commandSlotByteOffset,
  COMMAND_SLOT_FIELD_OFFSET,
  CONSUMER_OFFSET,
  OXIDAW_COMMAND_CAPACITY,
  OXIDAW_SHM_BYTES,
  PRODUCER_OFFSET,
} from './layout';

// These tests use a plain SharedArrayBuffer (available unconditionally in
// Node/Vitest — the cross-origin-isolation gate is a *browser* restriction on
// the constructor's visibility, not a Node.js one) and simulate the
// consumer side by hand, exercising exactly the read protocol described in
// §10.5 rather than importing any engine code (there is no TS-side consumer
// — the real consumer is the WASM engine).

function makeControlBlock(): SharedArrayBuffer {
  return new SharedArrayBuffer(OXIDAW_SHM_BYTES);
}

/** Minimal hand-rolled §10.5 consumer, for test purposes only. */
function drainAsConsumer(sab: SharedArrayBuffer): Array<{
  tag: number;
  targetId: number;
  value: number;
  sampleOffset: number;
}> {
  const i32 = new Int32Array(sab);
  const u32 = new Uint32Array(sab);
  const f32 = new Float32Array(sab);

  const writeIdxWord = PRODUCER_OFFSET.COMMAND_WRITE_INDEX / 4;
  const readIdxWord = CONSUMER_OFFSET.COMMAND_READ_INDEX / 4;

  let r = Atomics.load(i32, readIdxWord) >>> 0;
  const w = Atomics.load(i32, writeIdxWord) >>> 0;
  const drained = [];

  while (r !== w) {
    const base = commandSlotByteOffset(r) / 4;
    drained.push({
      tag: u32[base + COMMAND_SLOT_FIELD_OFFSET.TAG / 4],
      targetId: u32[base + COMMAND_SLOT_FIELD_OFFSET.TARGET_ID / 4],
      value: f32[base + COMMAND_SLOT_FIELD_OFFSET.VALUE / 4],
      sampleOffset: u32[base + COMMAND_SLOT_FIELD_OFFSET.SAMPLE_OFFSET / 4],
    });
    r = (r + 1) >>> 0;
  }
  Atomics.store(i32, readIdxWord, r);
  return drained;
}

describe('CommandRingProducer', () => {
  let sab: SharedArrayBuffer;
  let producer: CommandRingProducer;

  beforeEach(() => {
    sab = makeControlBlock();
    producer = new CommandRingProducer(sab);
  });

  it('publishes a command that a hand-rolled consumer can drain', () => {
    expect(producer.setFrequency(0, 880)).toBe(true);
    const drained = drainAsConsumer(sab);
    expect(drained).toEqual([
      { tag: CommandTag.SET_FREQUENCY, targetId: 0, value: 880, sampleOffset: 0 },
    ]);
  });

  it('encodes a live note as pitch plus 0.99 times its velocity, and releases by pitch', () => {
    producer.noteOn(3, 60, 1);
    producer.noteOn(3, 61, 0);
    producer.noteOff(3, 60);
    const [on, quiet, off] = drainAsConsumer(sab);
    // The engine takes the pitch as the whole part and the velocity as the fraction.
    expect(on.tag).toBe(CommandTag.NOTE_ON);
    expect(on.targetId).toBe(3);
    expect(Math.floor(on.value)).toBe(60);
    expect((on.value - 60) / 0.99).toBeCloseTo(1, 5);
    expect(Math.floor(quiet.value)).toBe(61);
    expect(quiet.value).toBe(61);
    expect(off).toEqual({ tag: CommandTag.NOTE_OFF, targetId: 3, value: 60, sampleOffset: 0 });
  });

  it('clamps a live note to the keyboard and to velocities 0..1', () => {
    producer.noteOn(0, 500, 9);
    producer.noteOn(0, -4, -1);
    const [high, low] = drainAsConsumer(sab);
    expect(Math.floor(high.value)).toBe(127);
    expect(high.value).toBeLessThan(128);
    expect(low.value).toBe(0);
  });

  it('setGain clamps to [0, 1] linear', () => {
    producer.setGain(0, 5);
    producer.setGain(0, -5);
    const drained = drainAsConsumer(sab);
    expect(drained[0].value).toBe(1);
    expect(drained[1].value).toBe(0);
  });

  it('setFrequency clamps to [20, 20000] Hz', () => {
    producer.setFrequency(0, 999999);
    producer.setFrequency(0, -10);
    const drained = drainAsConsumer(sab);
    expect(drained[0].value).toBe(20000);
    expect(drained[1].value).toBe(20);
  });

  it('play/stop publish transport tags with target/value ignored', () => {
    producer.play();
    producer.stop();
    const drained = drainAsConsumer(sab);
    expect(drained[0].tag).toBe(CommandTag.TRANSPORT_PLAY);
    expect(drained[1].tag).toBe(CommandTag.TRANSPORT_STOP);
  });

  it('seek carries the frame as target_id, clamped to u32', () => {
    producer.seek(96_000.7);
    producer.seek(-3);
    producer.seek(2 ** 40);
    const drained = drainAsConsumer(sab);
    expect(drained.map((c) => c.tag)).toEqual(Array(3).fill(CommandTag.TRANSPORT_SEEK));
    expect(drained.map((c) => c.targetId)).toEqual([96_000, 0, 0xffff_ffff]);
  });

  it('arrangementSwap carries the generation as a wrapping u32', () => {
    producer.arrangementSwap(7);
    producer.arrangementSwap(2 ** 32 + 1);
    const drained = drainAsConsumer(sab);
    expect(drained[0]).toMatchObject({ tag: CommandTag.ARRANGEMENT_SWAP, targetId: 7 });
    expect(drained[1].targetId).toBe(1);
  });

  it('track gain clamps to [0, 4] linear and pan to [-1, 1], addressed by slot', () => {
    producer.setTrackGain(3, 10);
    producer.setTrackGain(3, -1);
    producer.setTrackPan(63, -2);
    producer.setTrackPan(63, 0.25);
    const drained = drainAsConsumer(sab);
    expect(drained.map((c) => [c.tag, c.targetId, c.value])).toEqual([
      [CommandTag.TRACK_GAIN, 3, 4],
      [CommandTag.TRACK_GAIN, 3, 0],
      [CommandTag.TRACK_PAN, 63, -1],
      [CommandTag.TRACK_PAN, 63, 0.25],
    ]);
  });

  it('effect commands pack slot and parameter into target_id', () => {
    expect(producer.setEffectParam(255, 15, -6.5)).toBe(true);
    expect(producer.setEffectParam(3, 0, NaN)).toBe(false);
    producer.setEffectEnabled(7, false);
    producer.setEffectEnabled(7, true);
    const drained = drainAsConsumer(sab);
    expect(drained.map((c) => [c.tag, c.targetId, c.value])).toEqual([
      [CommandTag.EFFECT_PARAM, (255 << 8) | 15, -6.5],
      [CommandTag.EFFECT_ENABLED, 7, 0],
      [CommandTag.EFFECT_ENABLED, 7, 1],
    ]);
  });

  it('preserves FIFO order across many commands, and the consumer can drain them incrementally', () => {
    for (let i = 0; i < 10; i++) {
      producer.setFrequency(0, 100 + i);
    }
    const drained = drainAsConsumer(sab);
    expect(drained.map((c) => c.value)).toEqual([100, 101, 102, 103, 104, 105, 106, 107, 108, 109]);
  });

  it('drops writes and increments the dropped counter when the ring is full, without blocking', () => {
    // Fill the ring to capacity without ever draining.
    for (let i = 0; i < OXIDAW_COMMAND_CAPACITY; i++) {
      expect(
        producer.push({ tag: CommandTag.SET_GAIN, targetId: 0, value: 0.5, sampleOffset: 0 }),
      ).toBe(true);
    }
    expect(producer.droppedCount).toBe(0);

    // One more write is a genuine overflow.
    const result = producer.push({
      tag: CommandTag.SET_GAIN,
      targetId: 0,
      value: 0.5,
      sampleOffset: 0,
    });
    expect(result).toBe(false);
    expect(producer.droppedCount).toBe(1);

    // The dropped write must not have silently landed anywhere — draining
    // still yields exactly `capacity` commands, not capacity+1.
    expect(drainAsConsumer(sab)).toHaveLength(OXIDAW_COMMAND_CAPACITY);
  });

  it('after a drain frees space, subsequent writes succeed again (used = (write - read) unsigned wraparound math)', () => {
    for (let i = 0; i < OXIDAW_COMMAND_CAPACITY; i++) {
      producer.push({ tag: CommandTag.SET_GAIN, targetId: 0, value: 0, sampleOffset: 0 });
    }
    expect(
      producer.push({ tag: CommandTag.SET_GAIN, targetId: 0, value: 0, sampleOffset: 0 }),
    ).toBe(false);

    drainAsConsumer(sab);

    expect(producer.setFrequency(0, 440)).toBe(true);
  });

  it('write index wraps past 2^32 - 1 without breaking the used-slots math (unsigned arithmetic)', () => {
    const i32 = new Int32Array(sab);
    const writeIdxWord = PRODUCER_OFFSET.COMMAND_WRITE_INDEX / 4;
    const readIdxWord = CONSUMER_OFFSET.COMMAND_READ_INDEX / 4;

    // Put both indices right at the u32 wraparound boundary, ring "empty".
    const nearWrap = 0xffffffff >>> 0;
    Atomics.store(i32, writeIdxWord, nearWrap);
    Atomics.store(i32, readIdxWord, nearWrap);

    expect(producer.setFrequency(0, 220)).toBe(true); // write index becomes 0 after the store, wrapping cleanly
    const drained = drainAsConsumer(sab);
    expect(drained).toEqual([
      { tag: CommandTag.SET_FREQUENCY, targetId: 0, value: 220, sampleOffset: 0 },
    ]);
  });
});

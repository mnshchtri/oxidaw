import { describe, expect, it } from 'vitest';
import {
  CommandTag,
  COMMAND_SLOT_FIELD_OFFSET,
  COMMAND_SLOTS_OFFSET,
  CONSUMER_OFFSET,
  FREQUENCY_RANGE_HZ,
  GAIN_RANGE_LINEAR,
  HEADER_OFFSET,
  OXIDAW_COMMAND_CAPACITY,
  OXIDAW_COMMAND_SLOT_SIZE,
  OXIDAW_LAYOUT_VERSION,
  OXIDAW_MAX_CHANNELS,
  OXIDAW_RENDER_QUANTUM,
  OXIDAW_SHM_BYTES,
  OXIDAW_SHM_MAGIC,
  PRODUCER_OFFSET,
  StatusFlag,
  TELEMETRY_FIELD_OFFSET,
  TELEMETRY_OFFSET,
  TELEMETRY_READ_MAX_RETRIES,
  clamp,
  commandSlotByteOffset,
  dbToLinear,
} from './layout';

// Every literal in this file is transcribed by hand from
// docs/ARCHITECTURE.md §10 — a mismatch here means layout.ts has drifted from
// the frozen doc (or the doc changed without this file being updated), either
// of which breaks the Rust<->TS ABI silently at runtime otherwise.

describe('§10.2 constants', () => {
  it('magic is "OXDW" little-endian', () => {
    expect(OXIDAW_SHM_MAGIC).toBe(0x5744584f);
  });

  it('matches the doc table exactly', () => {
    expect(OXIDAW_LAYOUT_VERSION).toBe(1);
    expect(OXIDAW_COMMAND_CAPACITY).toBe(1024);
    expect(OXIDAW_COMMAND_SLOT_SIZE).toBe(16);
    expect(OXIDAW_MAX_CHANNELS).toBe(2);
    expect(OXIDAW_SHM_BYTES).toBe(16640);
    expect(OXIDAW_SHM_BYTES).toBe(0x4100);
    expect(OXIDAW_RENDER_QUANTUM).toBe(128);
  });

  it('command capacity is a power of two (required by the index & (capacity-1) mask)', () => {
    expect(Number.isInteger(Math.log2(OXIDAW_COMMAND_CAPACITY))).toBe(true);
  });
});

describe('§10.3 header offsets — 0x0000-0x003F', () => {
  it.each([
    ['magic', HEADER_OFFSET.MAGIC, 0x0000],
    ['layout_version', HEADER_OFFSET.LAYOUT_VERSION, 0x0004],
    ['sample_rate', HEADER_OFFSET.SAMPLE_RATE, 0x0008],
    ['command_capacity', HEADER_OFFSET.COMMAND_CAPACITY, 0x000c],
    ['command_slot_size', HEADER_OFFSET.COMMAND_SLOT_SIZE, 0x0010],
    ['channel_count', HEADER_OFFSET.CHANNEL_COUNT, 0x0014],
    ['command_slots_offset', HEADER_OFFSET.COMMAND_SLOTS_OFFSET, 0x0018],
    ['telemetry_offset', HEADER_OFFSET.TELEMETRY_OFFSET, 0x001c],
    ['render_quantum', HEADER_OFFSET.RENDER_QUANTUM, 0x0020],
  ])('%s is at 0x%s', (_name, actual, expected) => {
    expect(actual).toBe(expected);
  });

  it('the header field command_slots_offset/telemetry_offset values match the doc', () => {
    expect(COMMAND_SLOTS_OFFSET).toBe(0x00c0);
    expect(TELEMETRY_OFFSET).toBe(0x40c0);
  });
});

describe('§10.4 ring indices', () => {
  it('producer line', () => {
    expect(PRODUCER_OFFSET.COMMAND_WRITE_INDEX).toBe(0x0040);
    expect(PRODUCER_OFFSET.COMMAND_DROPPED_COUNT).toBe(0x0044);
  });

  it('consumer line', () => {
    expect(CONSUMER_OFFSET.COMMAND_READ_INDEX).toBe(0x0080);
  });

  it('producer and consumer lines are cache-line separated (each occupies its own 64-byte span)', () => {
    expect(PRODUCER_OFFSET.COMMAND_WRITE_INDEX).toBe(0x0040);
    expect(CONSUMER_OFFSET.COMMAND_READ_INDEX).toBe(0x0080);
    expect(COMMAND_SLOTS_OFFSET).toBe(0x00c0);
  });
});

describe('§10.5 command slots — 0x00C0-0x40BF', () => {
  it('slot field offsets', () => {
    expect(COMMAND_SLOT_FIELD_OFFSET.TAG).toBe(0x00);
    expect(COMMAND_SLOT_FIELD_OFFSET.TARGET_ID).toBe(0x04);
    expect(COMMAND_SLOT_FIELD_OFFSET.VALUE).toBe(0x08);
    expect(COMMAND_SLOT_FIELD_OFFSET.SAMPLE_OFFSET).toBe(0x0c);
  });

  it('commandSlotByteOffset(0) is exactly the command region base', () => {
    expect(commandSlotByteOffset(0)).toBe(0x00c0);
  });

  it('commandSlotByteOffset(1) is one slot (16 bytes) further', () => {
    expect(commandSlotByteOffset(1)).toBe(0x00c0 + 16);
  });

  it('commandSlotByteOffset wraps at the ring capacity via the power-of-two mask', () => {
    expect(commandSlotByteOffset(OXIDAW_COMMAND_CAPACITY)).toBe(commandSlotByteOffset(0));
    expect(commandSlotByteOffset(OXIDAW_COMMAND_CAPACITY + 5)).toBe(commandSlotByteOffset(5));
  });

  it('the last slot ends exactly at the telemetry offset (no gap, no overlap)', () => {
    const lastSlotStart = commandSlotByteOffset(OXIDAW_COMMAND_CAPACITY - 1);
    expect(lastSlotStart + OXIDAW_COMMAND_SLOT_SIZE).toBe(TELEMETRY_OFFSET);
  });

  it('command tags', () => {
    expect(CommandTag.NOOP).toBe(0);
    expect(CommandTag.TRANSPORT_PLAY).toBe(1);
    expect(CommandTag.TRANSPORT_STOP).toBe(2);
    expect(CommandTag.SET_FREQUENCY).toBe(3);
    expect(CommandTag.SET_GAIN).toBe(4);
  });

  it('frequency and gain ranges', () => {
    expect(FREQUENCY_RANGE_HZ).toEqual({ min: 20, max: 20000 });
    expect(GAIN_RANGE_LINEAR).toEqual({ min: 0, max: 1 });
  });
});

describe('§10.6 telemetry block — 0x40C0-0x40FF', () => {
  it('field offsets', () => {
    expect(TELEMETRY_FIELD_OFFSET.SEQ).toBe(0x00);
    expect(TELEMETRY_FIELD_OFFSET.STATUS_FLAGS).toBe(0x04);
    expect(TELEMETRY_FIELD_OFFSET.PLAYHEAD_LO).toBe(0x08);
    expect(TELEMETRY_FIELD_OFFSET.PLAYHEAD_HI).toBe(0x0c);
    expect(TELEMETRY_FIELD_OFFSET.PEAK_0).toBe(0x10);
    expect(TELEMETRY_FIELD_OFFSET.PEAK_1).toBe(0x14);
    expect(TELEMETRY_FIELD_OFFSET.RMS_0).toBe(0x18);
    expect(TELEMETRY_FIELD_OFFSET.RMS_1).toBe(0x1c);
    expect(TELEMETRY_FIELD_OFFSET.BLOCK_COUNTER).toBe(0x20);
    expect(TELEMETRY_FIELD_OFFSET.APPLIED_COMMAND_COUNT).toBe(0x24);
    expect(TELEMETRY_FIELD_OFFSET.OVERFLOW_OBSERVED_COUNT).toBe(0x28);
  });

  it('status flag bits', () => {
    expect(StatusFlag.ENGINE_READY).toBe(0x1);
    expect(StatusFlag.PLAYING).toBe(0x2);
    expect(StatusFlag.COMMAND_RING_OVERFLOW_SEEN).toBe(0x4);
    expect(StatusFlag.OUTPUT_CLIPPED).toBe(0x8);
  });

  it('bounded retry count for the seqlock reader', () => {
    expect(TELEMETRY_READ_MAX_RETRIES).toBe(4);
  });

  it('the telemetry block is exactly 64 bytes (0x40C0-0x40FF inclusive)', () => {
    expect(OXIDAW_SHM_BYTES - TELEMETRY_OFFSET).toBe(0x40);
  });
});

describe('dbToLinear (§10.5 gain conversion)', () => {
  it('0 dB is unity gain', () => {
    expect(dbToLinear(0)).toBeCloseTo(1, 10);
  });

  it('-20 dB is 0.1 linear (matches 10**(dB/20))', () => {
    expect(dbToLinear(-20)).toBeCloseTo(0.1, 10);
  });

  it('-infinity dB tends to 0', () => {
    expect(dbToLinear(-1000)).toBeLessThan(1e-49);
  });
});

describe('clamp', () => {
  it('passes values inside the range through', () => {
    expect(clamp(5, 0, 10)).toBe(5);
  });

  it('clamps below the minimum', () => {
    expect(clamp(-5, 0, 10)).toBe(0);
  });

  it('clamps above the maximum', () => {
    expect(clamp(15, 0, 10)).toBe(10);
  });

  it('treats non-finite values as the minimum, never NaN/Infinity into shared memory', () => {
    expect(clamp(NaN, 0, 10)).toBe(0);
    expect(clamp(Infinity, 0, 10)).toBe(0);
    expect(clamp(-Infinity, 0, 10)).toBe(0);
  });
});

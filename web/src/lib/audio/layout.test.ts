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
  NOTE_ENTRY_SIZE,
  NOTE_FIELD_OFFSET,
  NOTE_HEADER_SIZE,
  NOTE_TABLE_OFFSET,
  NOTE_TABLE_SIZE,
  noteTableOffset,
  OXIDAW_MAX_NOTES,
  OXIDAW_SHM_MAGIC,
  PRODUCER_OFFSET,
  StatusFlag,
  TELEMETRY_FIELD_OFFSET,
  TELEMETRY_OFFSET,
  TELEMETRY_READ_MAX_RETRIES,
  ARRANGEMENT_HEADER_FIELD_OFFSET,
  ARRANGEMENT_HEADER_SIZE,
  ARRANGEMENT_OFFSET,
  ARRANGEMENT_TABLE_SIZE,
  BUFFER_ENTRY_SIZE,
  BUFFER_TABLE_OFFSET,
  CLIP_ENTRY_SIZE,
  CLIP_FIELD_OFFSET,
  METER_ENTRY_SIZE,
  MIN_LOOP_FRAMES,
  METERS_OFFSET,
  OXIDAW_MAX_BUFFERS,
  OXIDAW_MAX_CLIPS,
  OXIDAW_MAX_TRACKS,
  TRACK_GAIN_RANGE_LINEAR,
  arrangementTableOffset,
  CAPTURE_FIELD_OFFSET,
  CAPTURE_OFFSET,
  CAPTURE_RECORD_BYTES,
  CAPTURE_RECORD_FRAMES,
  CAPTURE_RECORD_HEADER_BYTES,
  CAPTURE_SIZE,
  CAPTURE_STOPPED,
  INPUT_METER_INDEX,
  EFFECT_FIELD_OFFSET,
  EFFECT_HEADER_SIZE,
  EFFECT_RECORD_SIZE,
  EFFECT_TABLE_OFFSET,
  EFFECT_TABLE_SIZE,
  OXIDAW_MAX_EFFECT_PARAMS,
  OXIDAW_MAX_EFFECTS,
  OXIDAW_MAX_INSERTS,
  OXIDAW_MAX_TEMPO_SEGMENTS,
  OXIDAW_MAX_CLICK_SEGMENTS,
  CLICK_TABLE_OFFSET,
  CLICK_TABLE_SIZE,
  CLICK_HEADER_SIZE,
  CLICK_SEGMENT_SIZE,
  CLICK_FIELD_OFFSET,
  clickTableOffset,
  TEMPO_HEADER_SIZE,
  TEMPO_SEGMENT_SIZE,
  TEMPO_TABLE_OFFSET,
  TEMPO_TABLE_SIZE,
  effectTableOffset,
  tempoTableOffset,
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
    expect(OXIDAW_LAYOUT_VERSION).toBe(8);
    expect(OXIDAW_COMMAND_CAPACITY).toBe(1024);
    expect(OXIDAW_COMMAND_SLOT_SIZE).toBe(16);
    expect(OXIDAW_MAX_CHANNELS).toBe(2);
    expect(OXIDAW_SHM_BYTES).toBe(223296);
    expect(OXIDAW_SHM_BYTES).toBe(0x36840);
    expect(OXIDAW_MAX_TRACKS).toBe(64);
    expect(OXIDAW_MAX_BUFFERS).toBe(256);
    expect(OXIDAW_MAX_CLIPS).toBe(1024);
    expect(OXIDAW_RENDER_QUANTUM).toBe(128);
    expect(OXIDAW_MAX_EFFECTS).toBe(256);
    expect(OXIDAW_MAX_INSERTS).toBe(8);
    expect(OXIDAW_MAX_EFFECT_PARAMS).toBe(16);
    expect(OXIDAW_MAX_TEMPO_SEGMENTS).toBe(1024);
    expect(OXIDAW_MAX_CLICK_SEGMENTS).toBe(128);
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
    ['meters_offset', HEADER_OFFSET.METERS_OFFSET, 0x0024],
    ['buffer_table_offset', HEADER_OFFSET.BUFFER_TABLE_OFFSET, 0x0028],
    ['arrangement_offset', HEADER_OFFSET.ARRANGEMENT_OFFSET, 0x002c],
    ['max_tracks', HEADER_OFFSET.MAX_TRACKS, 0x0030],
    ['max_buffers', HEADER_OFFSET.MAX_BUFFERS, 0x0034],
    ['max_clips', HEADER_OFFSET.MAX_CLIPS, 0x0038],
    ['effect_table_offset', HEADER_OFFSET.EFFECT_TABLE_OFFSET, 0x003c],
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
    expect(CommandTag.TRANSPORT_SEEK).toBe(5);
    expect(CommandTag.ARRANGEMENT_SWAP).toBe(6);
    expect(CommandTag.TRACK_GAIN).toBe(256);
    expect(CommandTag.TRACK_PAN).toBe(257);
  });

  it('frequency and gain ranges', () => {
    expect(FREQUENCY_RANGE_HZ).toEqual({ min: 20, max: 20000 });
    expect(GAIN_RANGE_LINEAR).toEqual({ min: 0, max: 1 });
    expect(TRACK_GAIN_RANGE_LINEAR).toEqual({ min: 0, max: 4 });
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
    expect(TELEMETRY_FIELD_OFFSET.ARRANGEMENT_GENERATION).toBe(0x2c);
  });

  it('status flag bits', () => {
    expect(StatusFlag.ENGINE_READY).toBe(0x1);
    expect(StatusFlag.PLAYING).toBe(0x2);
    expect(StatusFlag.COMMAND_RING_OVERFLOW_SEEN).toBe(0x4);
    expect(StatusFlag.OUTPUT_CLIPPED).toBe(0x8);
    expect(StatusFlag.COUNTING_IN).toBe(0x10);
  });

  it('bounded retry count for the seqlock reader', () => {
    expect(TELEMETRY_READ_MAX_RETRIES).toBe(4);
  });

  it('the telemetry block is exactly 64 bytes, ending where v1 ended', () => {
    expect(METERS_OFFSET - TELEMETRY_OFFSET).toBe(0x40);
    expect(METERS_OFFSET).toBe(0x4100);
  });
});

describe('v2 regions (ADR-0009)', () => {
  it('region offsets and sizes', () => {
    expect(METERS_OFFSET).toBe(0x4100);
    expect(METER_ENTRY_SIZE).toBe(8);
    expect(BUFFER_TABLE_OFFSET).toBe(0x4500);
    expect(BUFFER_ENTRY_SIZE).toBe(16);
    expect(ARRANGEMENT_OFFSET).toBe(0x5500);
    expect(ARRANGEMENT_TABLE_SIZE).toBe(0x8040);
    expect(ARRANGEMENT_HEADER_SIZE).toBe(0x40);
    expect(CLIP_ENTRY_SIZE).toBe(32);
  });

  it('clip record fields, with v7 gain and fades (ADR-0016 §2)', () => {
    expect(CLIP_FIELD_OFFSET).toEqual({
      BUFFER_ID: 0x00,
      TRACK_SLOT: 0x04,
      START_FRAME: 0x08,
      LENGTH_FRAMES: 0x0c,
      SOURCE_OFFSET_FRAMES: 0x10,
      GAIN: 0x14,
      FADE_IN_FRAMES: 0x18,
      FADE_OUT_FRAMES: 0x1c,
    });
    expect(CLIP_FIELD_OFFSET.FADE_OUT_FRAMES + 4).toBe(CLIP_ENTRY_SIZE);
  });

  it('v6 header words: clip count and the loop region (ADR-0015 §2)', () => {
    expect(ARRANGEMENT_HEADER_FIELD_OFFSET).toEqual({
      CLIP_COUNT: 0x00,
      LOOP_START_FRAME: 0x04,
      LOOP_END_FRAME: 0x08,
    });
    expect(MIN_LOOP_FRAMES).toBe(128);
  });

  it('table 1 follows table 0 and ends where v3 begins', () => {
    expect(arrangementTableOffset(0)).toBe(0x5500);
    expect(arrangementTableOffset(1)).toBe(0xd540);
    expect(arrangementTableOffset(7)).toBe(0xd540);
    expect(arrangementTableOffset(1) + ARRANGEMENT_TABLE_SIZE).toBe(EFFECT_TABLE_OFFSET);
  });
});

describe('v3 regions (ADR-0011)', () => {
  it('region offsets and sizes', () => {
    expect(EFFECT_TABLE_OFFSET).toBe(0x15580);
    expect(EFFECT_TABLE_SIZE).toBe(0x8040);
    expect(EFFECT_HEADER_SIZE).toBe(0x40);
    expect(EFFECT_RECORD_SIZE).toBe(128);
    expect(TEMPO_TABLE_OFFSET).toBe(0x25600);
    expect(TEMPO_TABLE_SIZE).toBe(0x2040);
    expect(TEMPO_HEADER_SIZE).toBe(0x40);
    expect(TEMPO_SEGMENT_SIZE).toBe(8);
  });

  it('effect record fields', () => {
    expect(EFFECT_FIELD_OFFSET).toEqual({
      INSTANCE_SLOT: 0x00,
      TYPE_ID: 0x04,
      EPOCH: 0x08,
      CHAIN: 0x0c,
      POSITION: 0x10,
      ENABLED: 0x14,
      ARENA_OFFSET: 0x18,
      ARENA_LEN: 0x1c,
      PARAMS: 0x20,
    });
  });

  it('commands 258 and 259', () => {
    expect(CommandTag.EFFECT_PARAM).toBe(258);
    expect(CommandTag.EFFECT_ENABLED).toBe(259);
  });

  it('tables alternate and the tempo tables end at OXIDAW_SHM_BYTES', () => {
    expect(effectTableOffset(0)).toBe(0x15580);
    expect(effectTableOffset(1)).toBe(0x1d5c0);
    expect(effectTableOffset(3)).toBe(0x1d5c0);
    expect(effectTableOffset(1) + EFFECT_TABLE_SIZE).toBe(TEMPO_TABLE_OFFSET);
    expect(tempoTableOffset(0)).toBe(0x25600);
    expect(tempoTableOffset(1)).toBe(0x27640);
    expect(tempoTableOffset(1) + TEMPO_TABLE_SIZE).toBe(CAPTURE_OFFSET);
  });
});

describe('v4 capture block (ADR-0012 §3)', () => {
  it('sits after the tempo tables, before the click grid tables', () => {
    expect(CAPTURE_OFFSET).toBe(0x29680);
    expect(CAPTURE_SIZE).toBe(0xc0);
    expect(CAPTURE_OFFSET + CAPTURE_SIZE).toBe(CLICK_TABLE_OFFSET);
  });

  it('gives each writer its own cache line', () => {
    expect(CAPTURE_FIELD_OFFSET).toEqual({
      WRITE_INDEX: 0x00,
      DROPPED: 0x04,
      READ_INDEX: 0x40,
      RING_BYTE_OFFSET: 0x80,
      RING_CAPACITY: 0x84,
    });
  });

  it('records are a 16-byte header and 128 stereo f32 frames', () => {
    expect(CAPTURE_RECORD_FRAMES).toBe(128);
    expect(CAPTURE_RECORD_HEADER_BYTES).toBe(16);
    expect(CAPTURE_RECORD_BYTES).toBe(1040);
    expect(CAPTURE_STOPPED).toBe(0xffff_ffff);
  });

  it('commands 262 and 263 are the live note on and off', () => {
    expect(CommandTag.NOTE_ON).toBe(262);
    expect(CommandTag.NOTE_OFF).toBe(263);
  });

  it('commands 260 and 261, and the input meter is entry 65', () => {
    expect(CommandTag.CAPTURE).toBe(260);
    expect(CommandTag.TRACK_MONITOR).toBe(261);
    expect(INPUT_METER_INDEX).toBe(65);
  });
});

describe('v5 click grid tables (ADR-0014 §1)', () => {
  it('follow the capture block and end at OXIDAW_SHM_BYTES', () => {
    expect(CLICK_TABLE_OFFSET).toBe(0x29740);
    expect(CLICK_TABLE_SIZE).toBe(0x840);
    expect(CLICK_HEADER_SIZE).toBe(0x40);
    expect(CLICK_SEGMENT_SIZE).toBe(16);
    expect(clickTableOffset(0)).toBe(0x29740);
    expect(clickTableOffset(1)).toBe(0x29f80);
    expect(clickTableOffset(3)).toBe(0x29f80);
    expect(clickTableOffset(1) + CLICK_TABLE_SIZE).toBe(NOTE_TABLE_OFFSET);
  });

  it('segment fields', () => {
    expect(CLICK_FIELD_OFFSET).toEqual({
      START_FRAME: 0x0,
      CLICKS_PER_BAR: 0x4,
      FIRST_CLICK_IN_BAR: 0x6,
      FRAMES_PER_CLICK: 0x8,
    });
  });

  it('commands 7 and 8', () => {
    expect(CommandTag.METRONOME).toBe(7);
    expect(CommandTag.METRONOME_GAIN).toBe(8);
    expect(CommandTag.SETTLE).toBe(9);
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

describe('v8 note tables (ADR-0019 §2)', () => {
  it('follow the click grid tables and end at OXIDAW_SHM_BYTES', () => {
    expect(NOTE_TABLE_OFFSET).toBe(0x2a7c0);
    expect(NOTE_TABLE_SIZE).toBe(0x6040);
    expect(NOTE_HEADER_SIZE).toBe(0x40);
    expect(NOTE_ENTRY_SIZE).toBe(24);
    expect(OXIDAW_MAX_NOTES).toBe(1024);
    expect(noteTableOffset(0)).toBe(0x2a7c0);
    expect(noteTableOffset(1)).toBe(0x30800);
    expect(noteTableOffset(3)).toBe(0x30800);
    expect(noteTableOffset(1) + NOTE_TABLE_SIZE).toBe(OXIDAW_SHM_BYTES);
  });

  it('record fields', () => {
    expect(NOTE_FIELD_OFFSET).toEqual({
      TRACK_SLOT: 0x00,
      NOTE_ID: 0x04,
      PITCH: 0x08,
      VELOCITY: 0x0c,
      START_FRAME: 0x10,
      LENGTH_FRAMES: 0x14,
    });
  });
});

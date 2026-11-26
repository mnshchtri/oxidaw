// Shared-memory layout v7 — TypeScript half of the Rust <-> TS ABI contract.
//
// This file is the byte-exact mirror of docs/ARCHITECTURE.md §10
// ("Shared-memory layout (ADR-0001 / ADR-0002)"): v1 was frozen at M1
// (PR #2); v2 (docs/adr/0009-audio-tracks.md) only fills reserved fields and
// appends regions after 0x4100, so the first 0x4100 bytes are unchanged; v3
// (docs/adr/0011-effects.md) likewise fills the last reserved header word
// and appends the effect and tempo tables after 0x15580; v4
// (docs/adr/0012-audio-recording.md) appends the capture block after
// 0x29680 and uses meters entry 65 for the input; v5
// (docs/adr/0014-recording-timing.md) appends the click grid tables after
// 0x29740 and adds two global commands; v6
// (docs/adr/0015-punch-loop-takes.md) fills two reserved words of each
// arrangement header with the loop region and one reserved word of each
// capture record header with the loop pass; v7
// (docs/adr/0016-fades-crossfades-clip-gain.md) fills the clip record's
// reserved bytes with gain and fades; v8
// (docs/adr/0019-midi-notes-and-a-piano-roll.md) appends the note tables after
// 0x2a7c0 and swaps them with the arrangement. Every number below
// must match that table exactly — see
// layout.test.ts, which asserts each one individually against the doc so a
// drift is a loud test failure, not a silent runtime bug shared with the
// Rust-core agent's `#[repr(C)]` structs.
//
// Do not change a number here without also updating docs/ARCHITECTURE.md §10
// and bumping OXIDAW_LAYOUT_VERSION on both sides (§10.1 step 5: the main
// thread refuses to start if the engine's layout_version doesn't match this
// constant).

// ---------------------------------------------------------------------------
// §10.2 Constants
// ---------------------------------------------------------------------------

/** `"OXDW"`, little-endian u32. */
export const OXIDAW_SHM_MAGIC = 0x5744584f;

export const OXIDAW_LAYOUT_VERSION = 8;

/** Power-of-two command ring capacity (slots). Required for the `index & (capacity - 1)` mask trick in §10.4. */
export const OXIDAW_COMMAND_CAPACITY = 1024;

/** Bytes per command slot (§10.5). */
export const OXIDAW_COMMAND_SLOT_SIZE = 16;

/** Layout v1 caps channel count at 2 (stereo). */
export const OXIDAW_MAX_CHANNELS = 2;

/** Track slots addressable by commands and clips (v2). */
export const OXIDAW_MAX_TRACKS = 64;
/** Entries in the sample-buffer table (v2). */
export const OXIDAW_MAX_BUFFERS = 256;
/** Clips per arrangement table (v2). */
export const OXIDAW_MAX_CLIPS = 1024;

/** Effect instances in the engine's pool, and records per effect table (v3). */
export const OXIDAW_MAX_EFFECTS = 256;
/** Effects per chain (v3). */
export const OXIDAW_MAX_INSERTS = 8;
/** Parameter values per effect record (v3). */
export const OXIDAW_MAX_EFFECT_PARAMS = 16;
/** Segments per tempo table (v3). */
export const OXIDAW_MAX_TEMPO_SEGMENTS = 1024;
/** Segments per click grid table (v5). */
export const OXIDAW_MAX_CLICK_SEGMENTS = 128;

/** Notes per note table (v8). */
export const OXIDAW_MAX_NOTES = 1024;

/** Total size of the control block (v5's 0x2a7c0 plus v8's note tables). */
export const OXIDAW_SHM_BYTES = 0x36840; // 223296

/**
 * Render quantum (frames per `process()` call). Fixed by the Web Audio API's
 * AudioWorklet contract, not configurable — recorded in the header (§10.3)
 * purely so the engine and UI can both assert on it rather than assume it.
 */
export const OXIDAW_RENDER_QUANTUM = 128;

// ---------------------------------------------------------------------------
// §10.3 Header — 0x0000-0x003F (read-only after oxidaw_init)
// ---------------------------------------------------------------------------

export const HEADER_OFFSET = {
  MAGIC: 0x0000,
  LAYOUT_VERSION: 0x0004,
  SAMPLE_RATE: 0x0008,
  COMMAND_CAPACITY: 0x000c,
  COMMAND_SLOT_SIZE: 0x0010,
  CHANNEL_COUNT: 0x0014,
  COMMAND_SLOTS_OFFSET: 0x0018,
  TELEMETRY_OFFSET: 0x001c,
  RENDER_QUANTUM: 0x0020,
  METERS_OFFSET: 0x0024,
  BUFFER_TABLE_OFFSET: 0x0028,
  ARRANGEMENT_OFFSET: 0x002c,
  MAX_TRACKS: 0x0030,
  MAX_BUFFERS: 0x0034,
  MAX_CLIPS: 0x0038,
  /** v3: effect table 0; the tempo tables follow the two effect tables. */
  EFFECT_TABLE_OFFSET: 0x003c,
} as const;

/** Expected value of `command_slots_offset` in the header — see §10.5. */
export const COMMAND_SLOTS_OFFSET = 0x00c0;
/** Expected value of `telemetry_offset` in the header — see §10.6. */
export const TELEMETRY_OFFSET = 0x40c0;

// ---------------------------------------------------------------------------
// §10.4 Ring indices
// ---------------------------------------------------------------------------

/** Producer line — written only by the UI thread. */
export const PRODUCER_OFFSET = {
  COMMAND_WRITE_INDEX: 0x0040,
  COMMAND_DROPPED_COUNT: 0x0044,
  // 0x0048-0x007F reserved, zero.
} as const;

/** Consumer line — written only by the audio thread. */
export const CONSUMER_OFFSET = {
  COMMAND_READ_INDEX: 0x0080,
  // 0x0084-0x00BF reserved, zero.
} as const;

// ---------------------------------------------------------------------------
// §10.5 Command slots — 0x00C0-0x40BF
// ---------------------------------------------------------------------------

/** Field offsets *within* a single 16-byte command slot. */
export const COMMAND_SLOT_FIELD_OFFSET = {
  TAG: 0x00,
  TARGET_ID: 0x04,
  VALUE: 0x08,
  SAMPLE_OFFSET: 0x0c,
} as const;

/** Byte offset of command ring slot `index` (already masked into `[0, capacity)`). */
export function commandSlotByteOffset(index: number): number {
  const slot = index & (OXIDAW_COMMAND_CAPACITY - 1);
  return COMMAND_SLOTS_OFFSET + slot * OXIDAW_COMMAND_SLOT_SIZE;
}

/** §10.5 command tags. */
export const CommandTag = {
  NOOP: 0,
  /** v5: `target_id` = count-in frames (0 = none); ignored while already playing. */
  TRANSPORT_PLAY: 1,
  TRANSPORT_STOP: 2,
  SET_FREQUENCY: 3,
  SET_GAIN: 4,
  /** `target_id` = timeline frame to jump to. */
  TRANSPORT_SEEK: 5,
  /** `target_id` = arrangement generation; the engine switches to table `generation & 1`. */
  ARRANGEMENT_SWAP: 6,
  /** v5: `value` ≠ 0 turns the grid click on while the transport runs, 0 off. */
  METRONOME: 7,
  /** v5: `value` = linear click gain in [0, 1], smoothed. */
  METRONOME_GAIN: 8,
  SETTLE: 9,
  // 9-255 reserved: transport/global.
  /** `target_id` = track slot, `value` = linear gain in [0, 4]. */
  TRACK_GAIN: 256,
  /** `target_id` = track slot, `value` = pan in [-1, 1]. */
  TRACK_PAN: 257,
  /** v3: `target_id` = `instance_slot << 8 | param_index`, `value` = plain value in the parameter's unit. */
  EFFECT_PARAM: 258,
  /** v3: `target_id` = instance slot, `value` = 0 (bypass) or 1 (enabled). */
  EFFECT_ENABLED: 259,
  /** v4: `value` ≠ 0 starts writing capture records, 0 stops. */
  CAPTURE: 260,
  /** v4: `target_id` = track slot, `value` = 0 off, 1 input 1, 2 input 2, 3 both as stereo. */
  TRACK_MONITOR: 261,
  /** v8: `target_id` = track slot, `value` = `pitch + velocity * 0.99` (a live note, held until NOTE_OFF). */
  NOTE_ON: 262,
  /** v8: `target_id` = track slot, `value` = the pitch to release. */
  NOTE_OFF: 263,
  // 264-1023 reserved: graph/effect commands.
} as const;
export type CommandTagValue = (typeof CommandTag)[keyof typeof CommandTag];

/** Engine clamps frequency commands to this range (§10.5) — the UI should too, to avoid surprising clamps. */
export const FREQUENCY_RANGE_HZ = { min: 20, max: 20000 } as const;
/** `CMD_SET_GAIN` carries *linear* amplitude in this range (§10.5), not dB. */
export const GAIN_RANGE_LINEAR = { min: 0, max: 1 } as const;
/** `CMD_TRACK_GAIN`'s linear range: up to +12 dB, the engine clamps the same. */
export const TRACK_GAIN_RANGE_LINEAR = { min: 0, max: 4 } as const;

// ---------------------------------------------------------------------------
// §10.6 Telemetry block — 0x40C0-0x40FF (seqlock, single writer = audio thread)
// ---------------------------------------------------------------------------

export const TELEMETRY_FIELD_OFFSET = {
  SEQ: 0x00,
  STATUS_FLAGS: 0x04,
  PLAYHEAD_LO: 0x08,
  PLAYHEAD_HI: 0x0c,
  PEAK_0: 0x10,
  PEAK_1: 0x14,
  RMS_0: 0x18,
  RMS_1: 0x1c,
  BLOCK_COUNTER: 0x20,
  APPLIED_COMMAND_COUNT: 0x24,
  OVERFLOW_OBSERVED_COUNT: 0x28,
  /** v2: the last arrangement generation the engine switched to. */
  ARRANGEMENT_GENERATION: 0x2c,
  // 0x30-0x3F reserved, zero.
} as const;

/** `status_flags` bits (§10.6) — all others reserved, zero. */
export const StatusFlag = {
  ENGINE_READY: 0x1,
  PLAYING: 0x2,
  COMMAND_RING_OVERFLOW_SEEN: 0x4,
  OUTPUT_CLIPPED: 0x8,
  /** v5: a count-in is playing; the playhead holds until it ends. */
  COUNTING_IN: 0x10,
} as const;

/** §10.6: bounded seqlock-read retries before the reader gives up and reuses the previous frame's values. */
export const TELEMETRY_READ_MAX_RETRIES = 4;

// ---------------------------------------------------------------------------
// v2 regions (ADR-0009) — all written/read with plain or Relaxed accesses
// ---------------------------------------------------------------------------

/**
 * `{peak_l, peak_r}` f32 pairs: entry 0 = master, entry `1 + slot` = track,
 * and (v4) entry `INPUT_METER_INDEX` = the audio input. Written by the engine.
 */
export const METERS_OFFSET = 0x4100;
export const METER_ENTRY_SIZE = 8;
/** v4: the meters entry holding the input's peaks, before any monitoring. */
export const INPUT_METER_INDEX = 1 + 64;

/** `MAX_BUFFERS` × 16 B `{byte_offset, frames, channels, reserved}` u32s. Written by the main thread. */
export const BUFFER_TABLE_OFFSET = 0x4500;
export const BUFFER_ENTRY_SIZE = 16;

/**
 * Arrangement table 0; table 1 follows directly. Each: 0x40 header
 * (`clip_count`, `loop_start_frame`, `loop_end_frame` u32s at +0, +4, +8)
 * + `MAX_CLIPS` × 32 B clips.
 */
export const ARRANGEMENT_OFFSET = 0x5500;
export const ARRANGEMENT_TABLE_SIZE = 0x8040;
export const ARRANGEMENT_HEADER_SIZE = 0x40;
export const CLIP_ENTRY_SIZE = 32;

/** Field offsets within an arrangement header; the rest is reserved, zero. */
export const ARRANGEMENT_HEADER_FIELD_OFFSET = {
  CLIP_COUNT: 0x00,
  LOOP_START_FRAME: 0x04,
  LOOP_END_FRAME: 0x08,
} as const;

/** The engine loops only when `loop_end_frame > loop_start_frame + MIN_LOOP_FRAMES`. */
export const MIN_LOOP_FRAMES = 128;

/** Field offsets within a 32-byte clip record; `GAIN` is an f32, the rest u32 (v7: the last three). */
export const CLIP_FIELD_OFFSET = {
  BUFFER_ID: 0x00,
  TRACK_SLOT: 0x04,
  START_FRAME: 0x08,
  LENGTH_FRAMES: 0x0c,
  SOURCE_OFFSET_FRAMES: 0x10,
  GAIN: 0x14,
  FADE_IN_FRAMES: 0x18,
  FADE_OUT_FRAMES: 0x1c,
} as const;

/** Byte offset of arrangement table `table & 1`. */
export function arrangementTableOffset(table: number): number {
  return ARRANGEMENT_OFFSET + (table & 1) * ARRANGEMENT_TABLE_SIZE;
}

// ---------------------------------------------------------------------------
// v3 regions (ADR-0011) — written by the main thread, swapped with the arrangement
// ---------------------------------------------------------------------------

/** Effect table 0; table 1 follows directly. Each: 0x40 header (`count` u32 at +0) + `MAX_EFFECTS` × 128 B records. */
export const EFFECT_TABLE_OFFSET = 0x15580;
export const EFFECT_TABLE_SIZE = 0x8040;
export const EFFECT_HEADER_SIZE = 0x40;
export const EFFECT_RECORD_SIZE = 128;

/** Field offsets within a 128-byte effect record; +0x60..0x7F reserved, zero. */
export const EFFECT_FIELD_OFFSET = {
  INSTANCE_SLOT: 0x00,
  TYPE_ID: 0x04,
  EPOCH: 0x08,
  /** 0 = master, `1 + track slot` = that track. */
  CHAIN: 0x0c,
  POSITION: 0x10,
  /** u32, 0 or 1. Read only when the instance is created. */
  ENABLED: 0x14,
  /** Bytes from the start of the engine's linear memory. */
  ARENA_OFFSET: 0x18,
  /** f32s. */
  ARENA_LEN: 0x1c,
  /** `MAX_EFFECT_PARAMS` f32s. Read only when the instance is created. */
  PARAMS: 0x20,
} as const;

/** Tempo table 0; table 1 follows directly. Each: 0x40 header (`count` u32 at +0) + `MAX_TEMPO_SEGMENTS` × 8 B `{start_frame u32, seconds_per_beat f32}`. */
export const TEMPO_TABLE_OFFSET = 0x25600;
export const TEMPO_TABLE_SIZE = 0x2040;
export const TEMPO_HEADER_SIZE = 0x40;
export const TEMPO_SEGMENT_SIZE = 8;

/** Byte offset of effect table `table & 1`. */
export function effectTableOffset(table: number): number {
  return EFFECT_TABLE_OFFSET + (table & 1) * EFFECT_TABLE_SIZE;
}

/** Byte offset of tempo table `table & 1`. */
export function tempoTableOffset(table: number): number {
  return TEMPO_TABLE_OFFSET + (table & 1) * TEMPO_TABLE_SIZE;
}

// ---------------------------------------------------------------------------
// v4 capture block (ADR-0012 §3) — three cache lines, one writer each
// ---------------------------------------------------------------------------

export const CAPTURE_OFFSET = 0x29680;
export const CAPTURE_SIZE = 0xc0;

/** Byte offsets from `CAPTURE_OFFSET`. */
export const CAPTURE_FIELD_OFFSET = {
  /** Engine: records committed, free-running u32 (Release). */
  WRITE_INDEX: 0x00,
  /** Engine: records dropped because the ring was full. */
  DROPPED: 0x04,
  /** Recorder Worker: records consumed, free-running u32 (Release). */
  READ_INDEX: 0x40,
  /** Main thread: the ring's byte offset in linear memory; 0 = no ring. */
  RING_BYTE_OFFSET: 0x80,
  /** Main thread: the ring's length in records. */
  RING_CAPACITY: 0x84,
} as const;

/** Frames per capture record: one render quantum at most. */
export const CAPTURE_RECORD_FRAMES = 128;
/** `{timeline_frame, frames, pass, 0}` u32s before the PCM; `pass` counts loop wraps since Play. */
export const CAPTURE_RECORD_HEADER_BYTES = 16;
/** Header plus `CAPTURE_RECORD_FRAMES` interleaved stereo f32 frames. */
export const CAPTURE_RECORD_BYTES = CAPTURE_RECORD_HEADER_BYTES + CAPTURE_RECORD_FRAMES * 2 * 4;
/** `timeline_frame` of a record captured while the transport was stopped. */
export const CAPTURE_STOPPED = 0xffff_ffff;

// ---------------------------------------------------------------------------
// v5 click grid tables (ADR-0014 §1) — swapped with the arrangement
// ---------------------------------------------------------------------------

/** Click grid table 0; table 1 follows directly. Each: 0x40 header (`count` u32 at +0) + `MAX_CLICK_SEGMENTS` × 16 B. */
export const CLICK_TABLE_OFFSET = 0x29740;
export const CLICK_TABLE_SIZE = 0x840;
export const CLICK_HEADER_SIZE = 0x40;
export const CLICK_SEGMENT_SIZE = 16;

/** Field offsets within a 16-byte click segment. */
export const CLICK_FIELD_OFFSET = {
  /** u32 timeline frame of the segment's first click. */
  START_FRAME: 0x0,
  /** u16: clicks per bar (> 0). */
  CLICKS_PER_BAR: 0x4,
  /** u16: the first click's index in its bar; 0 is the accent. */
  FIRST_CLICK_IN_BAR: 0x6,
  /** f64 (two little-endian words): frames between clicks. */
  FRAMES_PER_CLICK: 0x8,
} as const;

/** Byte offset of click grid table `table & 1`. */
export function clickTableOffset(table: number): number {
  return CLICK_TABLE_OFFSET + (table & 1) * CLICK_TABLE_SIZE;
}

// ---------------------------------------------------------------------------
// v8 note tables (ADR-0019 §2) — swapped with the arrangement
// ---------------------------------------------------------------------------

/** Note table 0, right after the click grid tables; table 1 follows directly. Each: 0x40 header (`count` u32 at +0) + `MAX_NOTES` × 24 B, sorted by track slot, then start frame. */
export const NOTE_TABLE_OFFSET = 0x2a7c0;
export const NOTE_TABLE_SIZE = 0x6040;
export const NOTE_HEADER_SIZE = 0x40;
export const NOTE_ENTRY_SIZE = 24;

/** Field offsets within a 24-byte note record. */
export const NOTE_FIELD_OFFSET = {
  TRACK_SLOT: 0x00,
  /** The host's identity for the note; the engine never reads it. */
  NOTE_ID: 0x04,
  /** u32 MIDI pitch (the engine clamps to 127). */
  PITCH: 0x08,
  /** f32 in [0, 1]. */
  VELOCITY: 0x0c,
  START_FRAME: 0x10,
  LENGTH_FRAMES: 0x14,
} as const;

/** Byte offset of note table `table & 1`. */
export function noteTableOffset(table: number): number {
  return NOTE_TABLE_OFFSET + (table & 1) * NOTE_TABLE_SIZE;
}

// ---------------------------------------------------------------------------
// Derived sanity checks (also exercised individually in layout.test.ts)
// ---------------------------------------------------------------------------

/** `command_slots_offset` + capacity*slot_size must land exactly on `telemetry_offset` — no gap, no overlap. */
export function assertLayoutIsSelfConsistent(): void {
  const commandRegionEnd =
    COMMAND_SLOTS_OFFSET + OXIDAW_COMMAND_CAPACITY * OXIDAW_COMMAND_SLOT_SIZE;
  if (commandRegionEnd !== TELEMETRY_OFFSET) {
    throw new Error(
      `layout.ts is internally inconsistent: command region ends at 0x${commandRegionEnd.toString(16)}, ` +
        `but telemetry starts at 0x${TELEMETRY_OFFSET.toString(16)}`,
    );
  }
  const telemetryBlockSize = 0x40; // 0x40C0-0x40FF inclusive = 64 bytes.
  const regions: [string, number, number][] = [
    ['meters', METERS_OFFSET, 0x400],
    ['buffer table', BUFFER_TABLE_OFFSET, OXIDAW_MAX_BUFFERS * BUFFER_ENTRY_SIZE],
    [
      'arrangement tables',
      ARRANGEMENT_OFFSET,
      2 * (ARRANGEMENT_HEADER_SIZE + OXIDAW_MAX_CLIPS * CLIP_ENTRY_SIZE),
    ],
    ['effect tables', EFFECT_TABLE_OFFSET, 2 * EFFECT_TABLE_SIZE],
    ['tempo tables', TEMPO_TABLE_OFFSET, 2 * TEMPO_TABLE_SIZE],
    ['capture block', CAPTURE_OFFSET, CAPTURE_SIZE],
    ['click grid tables', CLICK_TABLE_OFFSET, 2 * CLICK_TABLE_SIZE],
    ['note tables', NOTE_TABLE_OFFSET, 2 * NOTE_TABLE_SIZE],
  ];
  let totalBytes = TELEMETRY_OFFSET + telemetryBlockSize;
  for (const [name, offset, size] of regions) {
    if (offset !== totalBytes) {
      throw new Error(
        `layout.ts is internally inconsistent: ${name} starts at 0x${offset.toString(16)}, ` +
          `expected 0x${totalBytes.toString(16)}`,
      );
    }
    totalBytes += size;
  }
  if (EFFECT_TABLE_SIZE !== EFFECT_HEADER_SIZE + OXIDAW_MAX_EFFECTS * EFFECT_RECORD_SIZE) {
    throw new Error('layout.ts is internally inconsistent: effect table size');
  }
  if (EFFECT_FIELD_OFFSET.PARAMS + OXIDAW_MAX_EFFECT_PARAMS * 4 > EFFECT_RECORD_SIZE) {
    throw new Error('layout.ts is internally inconsistent: effect params overflow the record');
  }
  if (TEMPO_TABLE_SIZE !== TEMPO_HEADER_SIZE + OXIDAW_MAX_TEMPO_SEGMENTS * TEMPO_SEGMENT_SIZE) {
    throw new Error('layout.ts is internally inconsistent: tempo table size');
  }
  if (CLICK_TABLE_SIZE !== CLICK_HEADER_SIZE + OXIDAW_MAX_CLICK_SEGMENTS * CLICK_SEGMENT_SIZE) {
    throw new Error('layout.ts is internally inconsistent: click table size');
  }
  if (NOTE_TABLE_SIZE !== NOTE_HEADER_SIZE + OXIDAW_MAX_NOTES * NOTE_ENTRY_SIZE) {
    throw new Error('layout.ts is internally inconsistent: note table size');
  }
  if (
    INPUT_METER_INDEX !== 1 + OXIDAW_MAX_TRACKS ||
    (1 + INPUT_METER_INDEX) * METER_ENTRY_SIZE > 0x400
  ) {
    throw new Error('layout.ts is internally inconsistent: meters overflow their region');
  }
  if (totalBytes !== OXIDAW_SHM_BYTES) {
    throw new Error(
      `layout.ts is internally inconsistent: computed total ${totalBytes}, but OXIDAW_SHM_BYTES = ${OXIDAW_SHM_BYTES}`,
    );
  }
}
assertLayoutIsSelfConsistent();

/**
 * dB -> linear amplitude, per §10.5: "The UI's slider is in dB and the UI
 * converts (10 ** (dB / 20)) before writing, so the audio thread never
 * evaluates a transcendental per command."
 */
export function dbToLinear(db: number): number {
  return 10 ** (db / 20);
}

/** Clamp a value into `[min, max]` — mirrors the engine-side clamp described in §10.5 so the UI doesn't send values it knows will be clamped silently differently. */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

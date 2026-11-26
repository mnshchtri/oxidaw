//! The shared-memory control block: byte-exact implementation of
//! `docs/ARCHITECTURE.md` §10 ("Shared-memory layout", layout v4 — a strict
//! extension of v2 (`docs/adr/0009-audio-tracks.md`), which extended the
//! frozen v1; v3 adds the effect and tempo tables of
//! `docs/adr/0011-effects.md`, v4 the capture block of
//! `docs/adr/0012-audio-recording.md`, v5 the click grid tables of
//! `docs/adr/0014-recording-timing.md`, v6 the loop region and capture
//! pass of `docs/adr/0015-punch-loop-takes.md`).
//!
//! This module is the Rust side of a hand-maintained contract with the
//! TypeScript main-thread code (ADR-0001/ADR-0002's documented cost: "any
//! change to the shared-memory command/meter layout must be kept in
//! lockstep by hand"). Every numeric constant below is copied verbatim from
//! §10.2–§10.6; the `#[test]`s at the bottom assert struct sizes and field
//! offsets so a future edit that drifts from the frozen layout fails CI
//! instead of silently desyncing from the TypeScript side.
//!
//! Lives in `oxidaw-engine`, not `oxidaw-wasm`, on purpose: the actual
//! producer/consumer/seqlock protocol logic here is pure byte-offset +
//! atomics manipulation with no wasm-specific API surface, which means it
//! can be exercised by ordinary native `#[test]`s against a plain
//! heap/stack buffer standing in for "the shared memory" — no wasm32
//! cross-compilation needed to test the protocol itself. `oxidaw-wasm`
//! contributes only the raw `extern "C"` exports and the static memory
//! region that a real [`ShmView`] points at.

use core::sync::atomic::{AtomicU32, Ordering};

// ---------------------------------------------------------------------
// §10.2 Constants
// ---------------------------------------------------------------------

/// `"OXDW"` read as little-endian bytes.
pub const SHM_MAGIC: u32 = 0x5744_584F;
/// Bumped only if this module's byte layout changes. `oxidaw_init` has no
/// host-supplied value to compare this against (its signature is fixed at
/// 3 params per ARCHITECTURE.md §10.1); the host is responsible for
/// reading this field back out of the header after `oxidaw_init` returns
/// and refusing to start if it disagrees — see [`OXIDAW_ERR_LAYOUT_VERSION`]
/// and `docs/dsp/wasm-abi.md`'s "Deviations from ADR-0001" section.
pub const LAYOUT_VERSION: u32 = 8;
/// Must stay a power of two — the SPSC index math (`index & (capacity-1)`)
/// depends on it.
pub const COMMAND_CAPACITY: u32 = 1024;
/// Bytes per command slot: `tag`, `target_id`, `value`, `sample_offset`,
/// each a 4-byte field (§10.5).
pub const COMMAND_SLOT_SIZE: u32 = 16;
/// Fixed output channel count (stereo).
pub const MAX_CHANNELS: u32 = 2;
/// Track slots addressable by `CMD_TRACK_*` and clip records (v2).
pub const MAX_TRACKS: u32 = 64;
/// Entries in the sample-buffer table (v2).
pub const MAX_BUFFERS: u32 = 256;
/// Clip records per arrangement table (v2).
pub const MAX_CLIPS: u32 = 1024;
/// Effect instances in the engine's pool, and records per effect table (v3).
pub const MAX_EFFECTS: u32 = 256;
/// Effects per chain (v3).
pub const MAX_INSERTS: u32 = 8;
/// Parameter values stored per effect record (v3).
pub const MAX_EFFECT_PARAMS: usize = 16;
/// Segments per tempo table (v3).
pub const MAX_TEMPO_SEGMENTS: u32 = 1024;
/// Segments per click grid table (v5).
pub const MAX_CLICK_SEGMENTS: u32 = 128;
/// Note records per note table (v8).
pub const MAX_NOTES: u32 = 1024;
/// Total size of the control block. `0x36840`.
pub const SHM_BYTES: usize = 223_296;
/// The engine renders in fixed 128-frame quanta (Web Audio's native
/// render quantum), independent of whatever block size a native host might
/// choose to call `process_block` with — see [`crate::Engine::process_block`].
pub const RENDER_QUANTUM: u32 = 128;

const _: () = assert!(COMMAND_CAPACITY.is_power_of_two());
const _: () = assert!(
    HEADER_LEN
        + PRODUCER_LEN
        + CONSUMER_LEN
        + COMMAND_SLOTS_LEN
        + TELEMETRY_LEN
        + METERS_LEN
        + BUFFER_TABLE_LEN
        + 2 * ARRANGEMENT_TABLE_LEN
        + 2 * EFFECT_TABLE_LEN
        + 2 * TEMPO_TABLE_LEN
        + CAPTURE_LEN
        + 2 * CLICK_TABLE_LEN
        + 2 * NOTE_TABLE_LEN
        == SHM_BYTES
);

// ---------------------------------------------------------------------
// §10.3 Header — 0x0000-0x003F (read-only after oxidaw_init)
// ---------------------------------------------------------------------

const OFF_MAGIC: usize = 0x0000;
const OFF_LAYOUT_VERSION: usize = 0x0004;
const OFF_SAMPLE_RATE: usize = 0x0008;
const OFF_COMMAND_CAPACITY: usize = 0x000C;
const OFF_COMMAND_SLOT_SIZE: usize = 0x0010;
const OFF_CHANNEL_COUNT: usize = 0x0014;
const OFF_COMMAND_SLOTS_OFFSET: usize = 0x0018;
const OFF_TELEMETRY_OFFSET: usize = 0x001C;
const OFF_RENDER_QUANTUM: usize = 0x0020;
// v2 fields, in what v1 reserved (and zeroed).
const OFF_METERS_OFFSET: usize = 0x0024;
const OFF_BUFFER_TABLE_OFFSET: usize = 0x0028;
const OFF_ARRANGEMENT_OFFSET: usize = 0x002C;
const OFF_MAX_TRACKS: usize = 0x0030;
const OFF_MAX_BUFFERS: usize = 0x0034;
const OFF_MAX_CLIPS: usize = 0x0038;
// v3 field, in the last word v2 reserved. The tempo tables follow the
// effect tables directly, so they need no header field of their own.
const OFF_EFFECT_TABLE_OFFSET: usize = 0x003C;
const HEADER_LEN: usize = 0x0040;

// ---------------------------------------------------------------------
// §10.4 Ring indices
// ---------------------------------------------------------------------

/// Producer line (UI thread only writes here).
const OFF_COMMAND_WRITE_INDEX: usize = 0x0040;
const OFF_COMMAND_DROPPED_COUNT: usize = 0x0044;
const PRODUCER_LEN: usize = 0x0040; // 0x0040..0x0080

/// Consumer line (audio thread only writes here). Cache-line-separated
/// from the producer line above so a knob-drag's writes can't false-share
/// a cache line with the audio thread's read_index writes and stall
/// `process()` (§10.2).
const OFF_COMMAND_READ_INDEX: usize = 0x0080;
const CONSUMER_LEN: usize = 0x0040; // 0x0080..0x00C0

// ---------------------------------------------------------------------
// §10.5 Command slots — 0x00C0-0x40BF
// ---------------------------------------------------------------------

/// Byte offset of the first command slot within the control block.
pub const COMMAND_SLOTS_OFFSET: usize = 0x00C0;
const COMMAND_SLOTS_LEN: usize = COMMAND_SLOT_SIZE as usize * COMMAND_CAPACITY as usize; // 0x4000

/// `slot & COMMAND_INDEX_MASK` reproduces `index & (capacity - 1)` — exact
/// across the free-running counter's u32 wraparound because capacity is a
/// power of two (§10.4).
const COMMAND_INDEX_MASK: u32 = COMMAND_CAPACITY - 1;

/// No-op: consumed and ignored, advances `read_index` like any other tag.
pub const CMD_NOOP: u32 = 0;
/// Starts the transport. Since v5, `target_id` is a count-in in frames
/// (0 = none): the engine clicks for that long with the playhead held,
/// then the song starts. `value` ignored.
pub const CMD_TRANSPORT_PLAY: u32 = 1;
/// Stops the transport. `target_id`/`value` ignored.
pub const CMD_TRANSPORT_STOP: u32 = 2;
/// Sets the oscillator's target frequency, in Hz. `target_id` is the voice
/// id (`0` at M1); `value` is clamped to `[20, 20000]` by the engine.
pub const CMD_SET_FREQUENCY: u32 = 3;
/// Sets the oscillator's target gain, as **linear** amplitude in `[0, 1]`
/// (not dB — the UI converts before writing, per §10.5).
pub const CMD_SET_GAIN: u32 = 4;
/// Moves the playhead to frame `target_id` (v2). `value` ignored.
pub const CMD_TRANSPORT_SEEK: u32 = 5;
/// Switches the engine to arrangement generation `target_id` (v2); the
/// clips are read from table `target_id & 1`. See [`ARRANGEMENT_OFFSET`].
pub const CMD_ARRANGEMENT_SWAP: u32 = 6;
/// Turns the metronome on (`value != 0`) or off (v5). It clicks while the
/// transport runs; a count-in clicks either way.
pub const CMD_METRONOME: u32 = 7;
/// Sets the metronome's **linear** gain, clamped to `[0, 1]` and smoothed
/// (v5).
pub const CMD_METRONOME_GAIN: u32 = 8;
/// Every engine-level smoother (test tone, track gain and pan, click gain)
/// jumps to its target (ADR-0018 §1): an offline render starts from a
/// settled mix instead of ramping from the defaults. `target_id`/`value`
/// ignored. A new tag, not a layout change: older engines ignore it.
pub const CMD_SETTLE: u32 = 9;
/// Sets track slot `target_id`'s gain, linear, clamped to `[0, 4]` (v2).
/// Mute/solo arrive already folded in as `0`.
pub const CMD_TRACK_GAIN: u32 = 256;
/// Sets track slot `target_id`'s pan, clamped to `[-1, 1]` (v2).
pub const CMD_TRACK_PAN: u32 = 257;
/// Sets a parameter of an effect instance (v3): `target_id` is
/// `instance_slot << 8 | param_index`, `value` a plain value in the
/// parameter's unit (the effect clamps it).
pub const CMD_EFFECT_PARAM: u32 = 258;
/// Bypasses (`value == 0`) or enables (anything else) effect instance
/// `target_id` (v3), with a 5 ms crossfade.
pub const CMD_EFFECT_ENABLED: u32 = 259;
/// Starts (`value != 0`) or stops (`value == 0`) writing input blocks to
/// the capture ring (v4). See [`CAPTURE_OFFSET`].
pub const CMD_CAPTURE: u32 = 260;
/// Sets which input track slot `target_id` monitors (v4): `value` 0 off,
/// 1 input 1, 2 input 2, 3 both as stereo. Anything else is ignored.
pub const CMD_TRACK_MONITOR: u32 = 261;
/// Starts a live note on track slot `target_id` (ADR-0019 §3, v8): `value`
/// is `pitch + velocity * 0.99` with pitch in `0..=127` and velocity in
/// `0.0..=1.0`, so the whole part is the pitch and the fraction the
/// velocity. The note holds until a matching [`CMD_NOTE_OFF`]. It sounds
/// whether or not the transport runs and is not part of the arrangement.
pub const CMD_NOTE_ON: u32 = 262;
/// Releases the live notes of pitch `value` on track slot `target_id`.
pub const CMD_NOTE_OFF: u32 = 263;

/// One command slot's payload, decoded from its 16 bytes. `target_id`
/// addresses parameters/voices numerically (never by name/string — see
/// ADR-0002: keeping this fixed-size and string-free is what keeps the
/// audio thread allocation-free while draining it).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Command {
    /// One of the `CMD_*` constants above (or an unrecognized value, which
    /// the engine must consume and ignore per §10.5).
    pub tag: u32,
    /// Numeric id of the parameter/voice this command addresses. `0` at
    /// M1 (single oscillator voice); reserved for multi-voice/multi-track
    /// addressing from M2 on.
    pub target_id: u32,
    /// The command's payload value; meaning depends on `tag` (see the
    /// `CMD_*` constants' docs).
    pub value: f32,
    /// Frames into the block this command applies at (`0 <= n <
    /// render_quantum`), for sample-accurate application (§10.5).
    pub sample_offset: u32,
}

// ---------------------------------------------------------------------
// §10.6 Telemetry block — 0x40C0-0x40FF (seqlock, single writer = audio thread)
// ---------------------------------------------------------------------

/// Byte offset of the telemetry block within the shared memory region.
pub const TELEMETRY_OFFSET: usize = 0x40C0;
const TELEMETRY_LEN: usize = 0x0040;

const T_OFF_SEQ: usize = 0x00;
const T_OFF_STATUS_FLAGS: usize = 0x04;
const T_OFF_PLAYHEAD_LO: usize = 0x08;
const T_OFF_PLAYHEAD_HI: usize = 0x0C;
const T_OFF_PEAK0: usize = 0x10;
const T_OFF_PEAK1: usize = 0x14;
const T_OFF_RMS0: usize = 0x18;
const T_OFF_RMS1: usize = 0x1C;
const T_OFF_BLOCK_COUNTER: usize = 0x20;
const T_OFF_APPLIED_COMMAND_COUNT: usize = 0x24;
const T_OFF_OVERFLOW_OBSERVED_COUNT: usize = 0x28;
const T_OFF_ARRANGEMENT_GENERATION: usize = 0x2C;

/// Engine has been initialized via `oxidaw_init` and is ready to process.
pub const ENGINE_READY: u32 = 0x1;
/// Transport is currently running.
pub const PLAYING: u32 = 0x2;
/// A producer-side command drop has been observed at least once (sticky).
pub const COMMAND_RING_OVERFLOW_SEEN: u32 = 0x4;
/// `abs(sample) >= 1.0` somewhere in the most recently rendered block.
pub const OUTPUT_CLIPPED: u32 = 0x8;
/// The transport is in a count-in (v5): `PLAYING` is set too, but the
/// playhead holds until the count-in ends.
pub const COUNTING_IN: u32 = 0x10;

/// A decoded snapshot of the telemetry block, as read by
/// [`ShmView::read_telemetry`] or written by [`ShmView::write_telemetry`].
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Telemetry {
    /// Bitmask of `ENGINE_READY`/`PLAYING`/`COMMAND_RING_OVERFLOW_SEEN`/`OUTPUT_CLIPPED`.
    pub status_flags: u32,
    /// Recombined from `playhead_lo`/`playhead_hi` — see the type-level
    /// doc on why the wire format splits a u64 into two u32 halves.
    pub playhead: u64,
    /// Per-channel peak absolute sample value observed in the most recent
    /// block (latest-value-wins, not a running max across blocks).
    pub peak: [f32; 2],
    /// Per-channel RMS level of the most recent block.
    pub rms: [f32; 2],
    /// Free-running count of blocks rendered since `oxidaw_init`.
    pub block_counter: u32,
    /// Number of commands applied while rendering the most recent block.
    pub applied_command_count: u32,
    /// Running total of dropped commands the engine has observed via
    /// `command_dropped_count` (monotonic once any overflow occurs).
    pub overflow_observed_count: u32,
    /// The last `CMD_ARRANGEMENT_SWAP` generation applied (v2) — the
    /// main thread's ack that the other table is free to rewrite.
    pub arrangement_generation: u32,
}

// ---------------------------------------------------------------------
// v2 regions — meters, buffer table, arrangement tables (ADR-0009)
// ---------------------------------------------------------------------

/// Byte offset of the meters: `{peak_l, peak_r}` f32 pairs, entry 0 the
/// master bus, entry `1 + slot` each track and (v4) entry
/// [`INPUT_METER_INDEX`] the audio input. Written with Relaxed atomics, no
/// seqlock — a meter tolerates tearing.
pub const METERS_OFFSET: usize = 0x4100;
const METERS_LEN: usize = 0x0400;
const METER_ENTRY_SIZE: usize = 8;
/// Meter entry of the audio input, after the tracks' (v4).
pub const INPUT_METER_INDEX: usize = 1 + MAX_TRACKS as usize;

/// Byte offset of the sample-buffer table: `MAX_BUFFERS` 16-byte
/// `{byte_offset, frames, channels, reserved}` entries, written by the
/// main thread before any arrangement that references them is published.
pub const BUFFER_TABLE_OFFSET: usize = 0x4500;
const BUFFER_TABLE_LEN: usize = 0x1000;
const BUFFER_ENTRY_SIZE: usize = 16;

/// Byte offset of arrangement table 0; table 1 follows it directly. Each
/// is a 0x40 header (`clip_count` at +0; since v6 `loop_start_frame` at
/// +4 and `loop_end_frame` at +8) and `MAX_CLIPS` 32-byte clips.
pub const ARRANGEMENT_OFFSET: usize = 0x5500;
const ARRANGEMENT_TABLE_LEN: usize = 0x8040;
const ARRANGEMENT_HEADER_LEN: usize = 0x40;
const OFF_LOOP_START: usize = 0x04;
const OFF_LOOP_END: usize = 0x08;
/// The shortest loop the engine plays (v6): a region must be longer than
/// this many frames, or looping is off.
pub const MIN_LOOP_FRAMES: u32 = 128;
const CLIP_SIZE: usize = 32;

const _: () = assert!(METERS_LEN >= (INPUT_METER_INDEX + 1) * METER_ENTRY_SIZE);
const _: () = assert!(BUFFER_TABLE_LEN == MAX_BUFFERS as usize * BUFFER_ENTRY_SIZE);
const _: () =
    assert!(ARRANGEMENT_TABLE_LEN == ARRANGEMENT_HEADER_LEN + MAX_CLIPS as usize * CLIP_SIZE);

// ---------------------------------------------------------------------
// v3 regions — effect tables, tempo tables (ADR-0011)
// ---------------------------------------------------------------------

/// Byte offset of effect table 0; table 1 follows it directly. Each is a
/// 0x40 header (`count` at +0) and `MAX_EFFECTS` 128-byte records. Table
/// `generation & 1` is read on `CMD_ARRANGEMENT_SWAP`, like the clips.
pub const EFFECT_TABLE_OFFSET: usize = 0x15580;
const EFFECT_TABLE_LEN: usize = 0x8040;
const EFFECT_HEADER_LEN: usize = 0x40;
const EFFECT_RECORD_SIZE: usize = 128;

/// Byte offset of tempo table 0; table 1 follows it directly. Each is a
/// 0x40 header (`count` at +0) and `MAX_TEMPO_SEGMENTS` 8-byte
/// `{start_frame u32, seconds_per_beat f32}` segments, sorted by frame.
/// Swapped with the arrangement too.
pub const TEMPO_TABLE_OFFSET: usize = 0x25600;
const TEMPO_TABLE_LEN: usize = 0x2040;
const TEMPO_HEADER_LEN: usize = 0x40;
const TEMPO_SEGMENT_SIZE: usize = 8;

/// Seconds per beat when the tempo table is empty (120 BPM).
pub const DEFAULT_SECONDS_PER_BEAT: f32 = 0.5;

const _: () = assert!(EFFECT_TABLE_OFFSET == ARRANGEMENT_OFFSET + 2 * ARRANGEMENT_TABLE_LEN);
const _: () =
    assert!(EFFECT_TABLE_LEN == EFFECT_HEADER_LEN + MAX_EFFECTS as usize * EFFECT_RECORD_SIZE);
const _: () = assert!(EFFECT_RECORD_SIZE >= 32 + MAX_EFFECT_PARAMS * 4);
const _: () = assert!(TEMPO_TABLE_OFFSET == EFFECT_TABLE_OFFSET + 2 * EFFECT_TABLE_LEN);
const _: () =
    assert!(TEMPO_TABLE_LEN == TEMPO_HEADER_LEN + MAX_TEMPO_SEGMENTS as usize * TEMPO_SEGMENT_SIZE);

// ---------------------------------------------------------------------
// v4 region — the capture block (ADR-0012)
// ---------------------------------------------------------------------

/// Byte offset of the capture block, right after the tempo tables. Three
/// cache lines, one per writer:
/// - `+0x00` engine: `write_index u32`, `dropped u32`;
/// - `+0x40` recorder Worker: `read_index u32`;
/// - `+0x80` main thread: `ring_byte_offset u32`, `ring_capacity u32`.
///
/// The ring itself lives in grown linear memory at `ring_byte_offset`:
/// `ring_capacity` records of [`CAPTURE_RECORD_BYTES`], one per rendered
/// chunk while capture is on. Indices are free-running, like the command
/// ring's; the ring is full when `write_index - read_index ==
/// ring_capacity`, and then the chunk is dropped and counted.
pub const CAPTURE_OFFSET: usize = 0x29680;
const CAPTURE_LEN: usize = 0xC0;
const OFF_CAPTURE_WRITE_INDEX: usize = CAPTURE_OFFSET;
const OFF_CAPTURE_DROPPED: usize = CAPTURE_OFFSET + 0x04;
const OFF_CAPTURE_READ_INDEX: usize = CAPTURE_OFFSET + 0x40;
const OFF_CAPTURE_RING_OFFSET: usize = CAPTURE_OFFSET + 0x80;
const OFF_CAPTURE_RING_CAPACITY: usize = CAPTURE_OFFSET + 0x84;

/// Frames per capture record: one render quantum. A chunk split by a
/// command's sample offset fills fewer.
pub const CAPTURE_RECORD_FRAMES: usize = RENDER_QUANTUM as usize;
/// Bytes of a record's header: `timeline_frame u32`, `frames u32`,
/// `pass u32` (v6: loop wraps since `CMD_TRANSPORT_PLAY`), one reserved
/// word.
pub const CAPTURE_RECORD_HEADER_BYTES: usize = 16;
/// Bytes per capture record: the header, then
/// [`CAPTURE_RECORD_FRAMES`] interleaved stereo `f32` frames.
pub const CAPTURE_RECORD_BYTES: usize =
    CAPTURE_RECORD_HEADER_BYTES + CAPTURE_RECORD_FRAMES * MAX_CHANNELS as usize * 4;
/// `timeline_frame` of a record captured while the transport was stopped.
pub const CAPTURE_STOPPED: u32 = 0xFFFF_FFFF;

const _: () = assert!(CAPTURE_OFFSET == TEMPO_TABLE_OFFSET + 2 * TEMPO_TABLE_LEN);
const _: () = assert!(CAPTURE_RECORD_BYTES == 1040);

// ---------------------------------------------------------------------
// v5 region — click grid tables (ADR-0014)
// ---------------------------------------------------------------------

/// Byte offset of click grid table 0, right after the capture block;
/// table 1 follows it directly. Each is a 0x40 header (`count` at +0)
/// and `MAX_CLICK_SEGMENTS` 16-byte segments, sorted by frame:
/// `{ start_frame u32, clicks_per_bar u16, first_click_in_bar u16,
/// frames_per_click f64 }`. Swapped with the arrangement, like the tempo
/// tables.
pub const CLICK_TABLE_OFFSET: usize = 0x29740;
const CLICK_TABLE_LEN: usize = 0x840;
const CLICK_HEADER_LEN: usize = 0x40;
const CLICK_SEGMENT_SIZE: usize = 16;

const _: () = assert!(CLICK_TABLE_OFFSET == CAPTURE_OFFSET + CAPTURE_LEN);
const _: () =
    assert!(CLICK_TABLE_LEN == CLICK_HEADER_LEN + MAX_CLICK_SEGMENTS as usize * CLICK_SEGMENT_SIZE);

// ---------------------------------------------------------------------
// v8 region — note tables (ADR-0019 §2)
// ---------------------------------------------------------------------

/// Byte offset of note table 0, right after the click grid tables; table
/// 1 follows it directly. Each is a 0x40 header (`count` at +0) and
/// `MAX_NOTES` 24-byte records, sorted by track slot and then start frame:
/// `{ track_slot u32, note_id u32, pitch u32, velocity f32, start_frame
/// u32, length_frames u32 }`. Swapped with the arrangement by the same
/// `CMD_ARRANGEMENT_SWAP`, so a clip and the notes next to it change
/// together. The header is full, so (like the tempo and click tables)
/// there is no header field for this offset.
pub const NOTE_TABLE_OFFSET: usize = 0x2A7C0;
const NOTE_TABLE_LEN: usize = 0x6040;
const NOTE_HEADER_LEN: usize = 0x40;
const NOTE_SIZE: usize = 24;

const _: () = assert!(NOTE_TABLE_OFFSET == CLICK_TABLE_OFFSET + 2 * CLICK_TABLE_LEN);
const _: () = assert!(NOTE_TABLE_LEN == NOTE_HEADER_LEN + MAX_NOTES as usize * NOTE_SIZE);

/// One buffer-table entry: interleaved f32 PCM at `byte_offset` in the
/// engine's linear memory (see [`crate::engine::SampleMemory`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BufferEntry {
    /// Address of the first sample, relative to the sample memory's base.
    pub byte_offset: u32,
    /// Frames (samples per channel).
    pub frames: u32,
    /// 1 or 2; anything else makes the buffer unplayable.
    pub channels: u32,
}

/// One clip record in an arrangement table. Frames are at the project
/// (= engine) sample rate.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClipEntry {
    /// Index into the buffer table.
    pub buffer_id: u32,
    /// Track slot this clip plays on. Tables are sorted by this field.
    pub track_slot: u32,
    /// Timeline frame the clip starts at.
    pub start_frame: u32,
    /// Frames the clip plays for.
    pub length_frames: u32,
    /// Frame within the buffer that plays at `start_frame`.
    pub source_offset_frames: u32,
    /// Linear gain applied to every sample (v7, ADR-0016 §2).
    pub gain: f32,
    /// Frames from `start_frame` over which the clip fades in (v7).
    pub fade_in_frames: u32,
    /// Frames before the end over which the clip fades out (v7).
    pub fade_out_frames: u32,
}

// Written by hand rather than derived: a derived `Default` would give
// `gain: 0.0`, a record that plays silence.
impl Default for ClipEntry {
    fn default() -> Self {
        Self {
            buffer_id: 0,
            track_slot: 0,
            start_frame: 0,
            length_frames: 0,
            source_offset_frames: 0,
            gain: 1.0,
            fade_in_frames: 0,
            fade_out_frames: 0,
        }
    }
}

/// One note record in a note table (v8). Frames are at the engine's
/// sample rate.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct NoteEntry {
    /// Track slot the note plays on. Tables are sorted by this field, then
    /// by `start_frame`.
    pub track_slot: u32,
    /// The host's identity for the note (its position in the table when
    /// published). Informational: voice allocation never reads it.
    pub note_id: u32,
    /// MIDI pitch; values above 127 are clamped by the voice.
    pub pitch: u32,
    /// Loudness in `0.0..=1.0`.
    pub velocity: f32,
    /// Timeline frame the note starts at.
    pub start_frame: u32,
    /// Frames the note is held for; the voice's release follows.
    pub length_frames: u32,
}

/// One effect-table record: an instance in a chain.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct EffectEntry {
    /// Index into the engine's pool, `< MAX_EFFECTS`.
    pub instance_slot: u32,
    /// The effect's `EffectDescriptor::type_id`.
    pub type_id: u32,
    /// Bumped by the main thread each time it gives `instance_slot` to a
    /// new effect. A new `(instance_slot, epoch)` pair means "create the
    /// instance"; a known one means "keep its state".
    pub epoch: u32,
    /// 0 = master, `1 + track slot` = that track.
    pub chain: u32,
    /// Position in the chain, `< MAX_INSERTS`.
    pub position: u32,
    /// Whether the effect starts enabled. Only read when the instance is
    /// created; afterwards `CMD_EFFECT_ENABLED` changes it.
    pub enabled: bool,
    /// Byte offset of the instance's effect memory, relative to the
    /// memory's base like a buffer's `byte_offset`. 0 with `arena_len` 0.
    pub arena_offset: u32,
    /// Length of the effect memory, in `f32`s.
    pub arena_len: u32,
    /// Parameter values, in descriptor order. Like `enabled`, only read
    /// when the instance is created.
    pub params: [f32; MAX_EFFECT_PARAMS],
}

/// One tempo-table segment: from `start_frame` on, a beat lasts
/// `seconds_per_beat`.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct TempoSegment {
    /// Timeline frame the segment starts at.
    pub start_frame: u32,
    /// Length of a quarter note, in seconds.
    pub seconds_per_beat: f32,
}

/// One click-grid segment (v5): from `start_frame` on, a click every
/// `frames_per_click` frames, `clicks_per_bar` to a bar. The segment's
/// first click is click `first_click_in_bar` of its bar; click 0 of a bar
/// is accented.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct ClickSegment {
    /// Timeline frame of the segment's first click.
    pub start_frame: u32,
    /// Clicks per bar: the time signature's numerator.
    pub clicks_per_bar: u16,
    /// Position of the first click within its bar.
    pub first_click_in_bar: u16,
    /// Distance between clicks. `f64`: an `f32` period would drift by
    /// frames over a long segment.
    pub frames_per_click: f64,
}

/// Shortest click period the engine accepts: 2000 BPM sixteenths at
/// 8 kHz. Anything shorter is a malformed table, not a tempo.
const MIN_FRAMES_PER_CLICK: f64 = 64.0;

impl ClickSegment {
    /// Whether the engine can click from this segment; a malformed one is
    /// skipped, never trusted.
    #[must_use]
    pub fn valid(&self) -> bool {
        self.clicks_per_bar > 0
            && self.first_click_in_bar < self.clicks_per_bar
            && self.frames_per_click.is_finite()
            && self.frames_per_click >= MIN_FRAMES_PER_CLICK
    }

    /// Frame of click `n`: `start_frame + round(n × frames_per_click)`,
    /// the same rounding the page uses for a beat's frame.
    #[must_use]
    pub fn click_frame(&self, n: u64) -> u64 {
        u64::from(self.start_frame) + libm::round(n as f64 * self.frames_per_click) as u64
    }

    /// The first click at or after `frame` (which must not be before the
    /// segment's start): its number and frame.
    #[must_use]
    pub fn click_at_or_after(&self, frame: u64) -> (u64, u64) {
        let since = frame.saturating_sub(u64::from(self.start_frame));
        // The estimate is off by at most one either way after rounding.
        let mut n = libm::ceil(since as f64 / self.frames_per_click) as u64;
        if n > 0 && self.click_frame(n - 1) >= frame {
            n -= 1;
        }
        while self.click_frame(n) < frame {
            n += 1;
        }
        (n, self.click_frame(n))
    }
}

/// `oxidaw_init` return codes (§10.1). Kept as plain `i32` constants rather
/// than a Rust `enum` because these values cross the `extern "C"` boundary
/// directly as the function's return type — an `enum`'s representation
/// would need `#[repr(i32)]` gymnastics for zero benefit here, since the
/// caller (JS) only ever sees a number.
pub const OXIDAW_OK: i32 = 0;
/// `ring_buffer_len < SHM_BYTES` or the pointer is misaligned.
pub const OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED: i32 = -1;
/// Reserved for a host/module [`LAYOUT_VERSION`] mismatch. Currently
/// unreachable from `oxidaw_init` itself: its signature stays the fixed
/// 3 params from ARCHITECTURE.md §10.1, so the module has no host-supplied
/// version to compare against inside that call. The real check is
/// JS-side, per §10.1 step 5 (read the header's `layout_version` back out
/// after `oxidaw_init` returns `0` and compare against the host's own
/// compiled-in constant). See `docs/dsp/wasm-abi.md`'s "Deviations from
/// ADR-0001" section for the full explanation.
pub const OXIDAW_ERR_LAYOUT_VERSION: i32 = -2;

/// Required base-pointer alignment (§10.2: "the base pointer is 64-byte
/// aligned and every field is naturally 4-byte aligned").
pub const SHM_ALIGN: usize = 64;

/// A non-owning view over a `SHM_BYTES`-long region, implementing the
/// header/ring/telemetry protocol from §10.
///
/// This is a thin wrapper around a raw pointer, not a `&mut [u8]`: the
/// whole point of this region is that it is read *and* written by two
/// independent threads (Rust's audio-thread code, and JS on the main
/// thread) with no borrow-checker-visible relationship between them — a
/// `&mut` reference asserting exclusive access would be a lie. All actual
/// safety here is established by the atomics/ordering discipline in each
/// method, matching §10.4-§10.6's producer/consumer/seqlock protocols
/// exactly, not by Rust's aliasing rules (which is why every
/// pointer-dereferencing method is `unsafe` to construct this type but the
/// methods themselves are safe to call once constructed correctly).
#[derive(Clone, Copy)]
pub struct ShmView {
    base: *mut u8,
}

// SAFETY: `ShmView` is Send/Sync by design — it's meant to be shared
// (conceptually, not via Rust's type system) between the audio thread and
// whatever else legitimately touches this memory. Every access through it
// already goes through explicit atomics with documented orderings, so
// there's no additional data-race exposure from allowing the *pointer
// itself* to cross a thread boundary — the actual hazard (if any) is
// entirely in whether callers respect the single-producer/single-consumer
// discipline, which is a protocol-level invariant this type can't enforce
// by itself. This mirrors how a raw pointer's `Send`/`Sync` is normally
// left unimplemented out of caution, but here we know the concurrent-use
// story and it's covered by ADR-0002.
unsafe impl Send for ShmView {}
unsafe impl Sync for ShmView {}

impl ShmView {
    /// Wraps a raw pointer as a shared-memory view.
    ///
    /// # Safety
    /// `base` must be non-null, [`SHM_ALIGN`]-aligned, and valid for
    /// reads and writes of [`SHM_BYTES`] for as long as the returned view
    /// (or any copy of it) is used, per §10.2.
    #[must_use]
    pub unsafe fn new(base: *mut u8) -> Self {
        Self { base }
    }

    /// Raw base address, for `oxidaw_shm_ptr()`.
    #[must_use]
    pub fn as_ptr(self) -> *mut u8 {
        self.base
    }

    // -- raw field access -------------------------------------------------
    //
    // SAFETY (applies to every `unsafe` block in this impl, stated once
    // here rather than repeated at every call site): every offset used
    // below is a compile-time constant less than SHM_BYTES, and the
    // caller of `ShmView::new` already promised the base pointer is valid
    // for SHM_BYTES bytes and SHM_ALIGN-aligned — SHM_ALIGN (64) is a
    // multiple of every field's natural alignment (4 bytes), so every
    // `.add(offset).cast()` below produces a pointer that is itself
    // validly aligned for the u32/f32 it's cast to, without needing a
    // runtime check per access (that would itself be real-time-unsafe:
    // branches are fine, but we specifically don't want to *compute*
    // alignment repeatedly in the hot path).

    unsafe fn atomic_u32_at(self, offset: usize) -> &'static AtomicU32 {
        // `AtomicU32::from_ptr` (not forming a `&mut u32` ourselves first)
        // is exactly the tool for "this memory is concurrently accessed
        // from outside Rust's aliasing model" — it lets us do atomic ops
        // through a raw pointer without ever claiming unique (`&mut`)
        // access to memory JS might be touching at the same instant, which
        // would be immediate undefined behavior even if we "got away with
        // it" in practice.
        unsafe { AtomicU32::from_ptr(self.base.add(offset).cast::<u32>()) }
    }

    unsafe fn write_u32_plain(self, offset: usize, value: u32) {
        unsafe { self.base.add(offset).cast::<u32>().write(value) }
    }

    unsafe fn read_u32_plain(self, offset: usize) -> u32 {
        unsafe { self.base.add(offset).cast::<u32>().read() }
    }

    unsafe fn write_f32_plain(self, offset: usize, value: f32) {
        unsafe { self.base.add(offset).cast::<f32>().write(value) }
    }

    unsafe fn read_f32_plain(self, offset: usize) -> f32 {
        unsafe { self.base.add(offset).cast::<f32>().read() }
    }

    // -- §10.1 oxidaw_init --------------------------------------------

    /// Writes the header, zeroes the ring indices and telemetry block, and
    /// sets `ENGINE_READY`. Mirrors §10.1's description of `oxidaw_init`
    /// exactly (the `extern "C" fn oxidaw_init` in `oxidaw-wasm` is a thin
    /// wrapper around this plus the length/alignment/version checks it
    /// documents).
    pub fn init(self, sample_rate: u32) {
        // Header: written once here, read-only afterward (§10.3) — plain
        // stores are correct because nothing else observes this memory
        // until after `oxidaw_init` returns and `ENGINE_READY` is set,
        // i.e. there is no concurrent reader yet to race with.
        unsafe {
            self.write_u32_plain(OFF_MAGIC, SHM_MAGIC);
            self.write_u32_plain(OFF_LAYOUT_VERSION, LAYOUT_VERSION);
            self.write_u32_plain(OFF_SAMPLE_RATE, sample_rate);
            self.write_u32_plain(OFF_COMMAND_CAPACITY, COMMAND_CAPACITY);
            self.write_u32_plain(OFF_COMMAND_SLOT_SIZE, COMMAND_SLOT_SIZE);
            self.write_u32_plain(OFF_CHANNEL_COUNT, MAX_CHANNELS);
            self.write_u32_plain(OFF_COMMAND_SLOTS_OFFSET, COMMAND_SLOTS_OFFSET as u32);
            self.write_u32_plain(OFF_TELEMETRY_OFFSET, TELEMETRY_OFFSET as u32);
            self.write_u32_plain(OFF_RENDER_QUANTUM, RENDER_QUANTUM);
            self.write_u32_plain(OFF_METERS_OFFSET, METERS_OFFSET as u32);
            self.write_u32_plain(OFF_BUFFER_TABLE_OFFSET, BUFFER_TABLE_OFFSET as u32);
            self.write_u32_plain(OFF_ARRANGEMENT_OFFSET, ARRANGEMENT_OFFSET as u32);
            self.write_u32_plain(OFF_MAX_TRACKS, MAX_TRACKS);
            self.write_u32_plain(OFF_MAX_BUFFERS, MAX_BUFFERS);
            self.write_u32_plain(OFF_MAX_CLIPS, MAX_CLIPS);
            self.write_u32_plain(OFF_EFFECT_TABLE_OFFSET, EFFECT_TABLE_OFFSET as u32);
            for off in (OFF_EFFECT_TABLE_OFFSET + 4..HEADER_LEN).step_by(4) {
                self.write_u32_plain(off, 0);
            }
        }

        // Ring indices: zeroed with a plain store at init (no producer or
        // consumer is running yet), but from here on they're only ever
        // touched via the atomics in `push_command`/`drain_commands`.
        self.atomic_u32_at_pub(OFF_COMMAND_WRITE_INDEX)
            .store(0, Ordering::Relaxed);
        self.atomic_u32_at_pub(OFF_COMMAND_DROPPED_COUNT)
            .store(0, Ordering::Relaxed);
        self.atomic_u32_at_pub(OFF_COMMAND_READ_INDEX)
            .store(0, Ordering::Relaxed);

        // v2 regions: no meters, no buffers, both arrangement tables
        // empty. Nothing else is running yet, same as the header above.
        for off in (METERS_OFFSET..SHM_BYTES).step_by(4) {
            unsafe { self.write_u32_plain(off, 0) };
        }

        self.write_telemetry(&Telemetry {
            status_flags: ENGINE_READY,
            ..Telemetry::default()
        });
    }

    fn atomic_u32_at_pub(self, offset: usize) -> &'static AtomicU32 {
        // SAFETY: see the blanket comment above `atomic_u32_at`.
        unsafe { self.atomic_u32_at(offset) }
    }

    // -- §10.5 producer (UI thread; also used by `oxidaw_push_command`
    //    and by tests standing in for the UI thread) -------------------

    /// Attempts to publish `cmd` into the ring. Returns `Err` (and bumps
    /// `command_dropped_count`) if the ring is full, per ADR-0002's
    /// backpressure policy: never block, never spin, drop and count.
    pub fn push_command(self, cmd: Command) -> Result<(), CommandRingFull> {
        let write_idx = self.atomic_u32_at_pub(OFF_COMMAND_WRITE_INDEX);
        let read_idx = self.atomic_u32_at_pub(OFF_COMMAND_READ_INDEX);
        let dropped = self.atomic_u32_at_pub(OFF_COMMAND_DROPPED_COUNT);

        // Own last write, no one else writes write_index: Relaxed is
        // sufficient (this is just "read back what I wrote").
        let w = write_idx.load(Ordering::Relaxed);
        // Must observe the consumer's progress to size-check correctly;
        // paired to the consumer's Relaxed store of read_index (see
        // `drain_commands`) — Relaxed is fine on *both* ends of this pair
        // because no other memory's visibility depends on read_index
        // (unlike write_index below, whose Acquire/Release pairing is
        // what makes the command *payload* itself visible-before the
        // consumer reads it).
        let r = read_idx.load(Ordering::Relaxed);

        // Unsigned wraparound-correct "used" count — never compare the
        // two indices with `<` (§10.4): they're free-running counters
        // that wrap at 2^32, and only the *difference*, computed in
        // wrapping u32 arithmetic, stays meaningful across a wrap.
        let used = w.wrapping_sub(r);
        if used >= COMMAND_CAPACITY {
            dropped.fetch_add(1, Ordering::Relaxed);
            return Err(CommandRingFull);
        }

        let slot_offset =
            COMMAND_SLOTS_OFFSET + COMMAND_SLOT_SIZE as usize * (w & COMMAND_INDEX_MASK) as usize;
        // Plain (non-atomic) stores, per §10.5's producer protocol — safe
        // because the consumer never reads this slot until it observes
        // the write_index publish below, and that publish is what
        // establishes "these plain writes happened-before" for the
        // consumer (see the Acquire load in `drain_commands`).
        unsafe {
            self.write_u32_plain(slot_offset, cmd.tag);
            self.write_u32_plain(slot_offset + 0x04, cmd.target_id);
            self.write_f32_plain(slot_offset + 0x08, cmd.value);
            self.write_u32_plain(slot_offset + 0x0C, cmd.sample_offset);
        }

        // The publish barrier (§10.5 step 4): Release ensures the three
        // plain stores above are visible to any thread that subsequently
        // Acquire-loads this same write_index value (the consumer, in
        // `drain_commands`). JS's `Atomics.store` has no weaker-than-
        // seq-cst option, but seq-cst is strictly stronger than what
        // Release/Acquire requires here, so a JS producer and a Rust
        // consumer (or vice versa) interoperate correctly even though
        // this side asks for the minimum ordering that's actually needed.
        write_idx.store(w.wrapping_add(1), Ordering::Release);
        Ok(())
    }

    // -- §10.5 consumer (audio thread, top of process()) ----------------

    /// Drains all currently-published commands, calling `apply` for each
    /// in order, and advances `command_read_index`. Returns the number of
    /// commands applied. Bounded by `COMMAND_CAPACITY` iterations — this
    /// can never spin unboundedly even if memory were somehow corrupted,
    /// which matters because this runs on the real-time thread.
    pub fn drain_commands<F: FnMut(Command)>(self, mut apply: F) -> u32 {
        let write_idx = self.atomic_u32_at_pub(OFF_COMMAND_WRITE_INDEX);
        let read_idx = self.atomic_u32_at_pub(OFF_COMMAND_READ_INDEX);

        // Relaxed: we are the only writer of read_index, so this is just
        // "what did I last store" — no cross-thread synchronization is
        // needed to read back our own prior write.
        let mut r = read_idx.load(Ordering::Relaxed);
        // Acquire: synchronizes-with the producer's Release store in
        // `push_command`, making that command's plain field writes
        // visible before we read them below.
        let w = write_idx.load(Ordering::Acquire);

        let mut applied = 0u32;
        while r != w && applied < COMMAND_CAPACITY {
            let slot_offset = COMMAND_SLOTS_OFFSET
                + COMMAND_SLOT_SIZE as usize * (r & COMMAND_INDEX_MASK) as usize;
            let cmd = unsafe {
                Command {
                    tag: self.read_u32_plain(slot_offset),
                    target_id: self.read_u32_plain(slot_offset + 0x04),
                    value: self.read_f32_plain(slot_offset + 0x08),
                    sample_offset: self.read_u32_plain(slot_offset + 0x0C),
                }
            };
            apply(cmd);
            r = r.wrapping_add(1);
            applied += 1;
        }

        // Relaxed store: publishes our progress for the producer's
        // backpressure check (`push_command`'s Relaxed load of
        // read_index above) — no payload memory's visibility depends on
        // this specific store, so Relaxed is correct, not just
        // "convenient".
        read_idx.store(r, Ordering::Relaxed);
        applied
    }

    /// Reads `command_dropped_count` (Relaxed — a diagnostic counter with
    /// no payload dependent on its ordering; see `write_telemetry`'s
    /// overflow bookkeeping, which is the only consumer of this).
    pub fn dropped_count(self) -> u32 {
        self.atomic_u32_at_pub(OFF_COMMAND_DROPPED_COUNT)
            .load(Ordering::Relaxed)
    }

    // -- §10.6 telemetry seqlock -----------------------------------------

    /// Writes a new telemetry snapshot using the seqlock protocol. Called
    /// once per block, after rendering, by the audio thread only (single
    /// writer — §10.6).
    pub fn write_telemetry(self, t: &Telemetry) {
        let seq = self.atomic_u32_at_pub(TELEMETRY_OFFSET + T_OFF_SEQ);

        // The seq field's two transitions (odd = "write in progress", even
        // = "stable") use SeqCst rather than the Acquire/Release that
        // would be the "minimal correct" choice on paper. Seqlocks are a
        // well-known case where Acquire/Release reasoning is easy to get
        // subtly wrong (the odd-store in particular needs to prevent the
        // *subsequent* field writes from becoming visible before it, which
        // is a stronger requirement than what a plain Release on that
        // store guarantees in the C++/Rust memory model — Release only
        // orders what came *before* it, not what comes after). SeqCst
        // sidesteps that entire class of bug for the cost of one
        // relatively expensive fence per *block* (~370/sec at 128 frames @
        // 48kHz) — cheap compared to per-sample or per-command costs
        // elsewhere in this file, so there's no real-time-safety reason to
        // risk the subtlety here.
        let s = seq.load(Ordering::Relaxed); // only this thread writes seq; Relaxed read-back of our own state.
        seq.store(s.wrapping_add(1), Ordering::SeqCst); // now odd: "write in progress".

        let base = TELEMETRY_OFFSET;
        // Payload fields use Relaxed *atomics*, not plain stores, even
        // though only one thread ever writes them: a reader can observe
        // these bytes mid-update (that's the entire point of a seqlock —
        // it tolerates a torn read and detects it via `seq`, rather than
        // blocking). A plain (non-atomic) store/load pair on memory that
        // a reader thread may genuinely observe concurrently is a data
        // race by the letter of Rust's memory model even if the seqlock
        // makes it "safe" in the practical sense (the reader always
        // discards torn reads) — using Relaxed atomics keeps every
        // individual field access itself well-defined (no torn *word*,
        // just possibly-stale content across fields), while the seq field
        // above is what actually detects and handles inter-field
        // tearing.
        self.atomic_u32_at_pub(base + T_OFF_STATUS_FLAGS)
            .store(t.status_flags, Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_PLAYHEAD_LO)
            .store((t.playhead & 0xFFFF_FFFF) as u32, Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_PLAYHEAD_HI)
            .store((t.playhead >> 32) as u32, Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_PEAK0)
            .store(t.peak[0].to_bits(), Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_PEAK1)
            .store(t.peak[1].to_bits(), Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_RMS0)
            .store(t.rms[0].to_bits(), Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_RMS1)
            .store(t.rms[1].to_bits(), Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_BLOCK_COUNTER)
            .store(t.block_counter, Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_APPLIED_COMMAND_COUNT)
            .store(t.applied_command_count, Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_OVERFLOW_OBSERVED_COUNT)
            .store(t.overflow_observed_count, Ordering::Relaxed);
        self.atomic_u32_at_pub(base + T_OFF_ARRANGEMENT_GENERATION)
            .store(t.arrangement_generation, Ordering::Relaxed);

        seq.store(s.wrapping_add(2), Ordering::SeqCst); // back to even: "stable", publishes every field above.
    }

    /// Reads the telemetry block using the seqlock protocol: retries up to
    /// 4 times on a torn read, then gives up and returns `None` rather
    /// than spinning unboundedly (§10.6: "the UI thread must never spin
    /// unboundedly, and must never call `Atomics.wait`"). Primarily
    /// exercised by this crate's own tests (simulating the UI thread) —
    /// the real UI-thread reader is TypeScript.
    #[must_use]
    pub fn read_telemetry(self) -> Option<Telemetry> {
        let seq = self.atomic_u32_at_pub(TELEMETRY_OFFSET + T_OFF_SEQ);
        let base = TELEMETRY_OFFSET;

        for _ in 0..4 {
            let s1 = seq.load(Ordering::SeqCst);
            if !s1.is_multiple_of(2) {
                continue; // write in progress, retry.
            }

            let status_flags = self
                .atomic_u32_at_pub(base + T_OFF_STATUS_FLAGS)
                .load(Ordering::Relaxed);
            let lo = self
                .atomic_u32_at_pub(base + T_OFF_PLAYHEAD_LO)
                .load(Ordering::Relaxed);
            let hi = self
                .atomic_u32_at_pub(base + T_OFF_PLAYHEAD_HI)
                .load(Ordering::Relaxed);
            let peak0 = f32::from_bits(
                self.atomic_u32_at_pub(base + T_OFF_PEAK0)
                    .load(Ordering::Relaxed),
            );
            let peak1 = f32::from_bits(
                self.atomic_u32_at_pub(base + T_OFF_PEAK1)
                    .load(Ordering::Relaxed),
            );
            let rms0 = f32::from_bits(
                self.atomic_u32_at_pub(base + T_OFF_RMS0)
                    .load(Ordering::Relaxed),
            );
            let rms1 = f32::from_bits(
                self.atomic_u32_at_pub(base + T_OFF_RMS1)
                    .load(Ordering::Relaxed),
            );
            let block_counter = self
                .atomic_u32_at_pub(base + T_OFF_BLOCK_COUNTER)
                .load(Ordering::Relaxed);
            let applied_command_count = self
                .atomic_u32_at_pub(base + T_OFF_APPLIED_COMMAND_COUNT)
                .load(Ordering::Relaxed);
            let overflow_observed_count = self
                .atomic_u32_at_pub(base + T_OFF_OVERFLOW_OBSERVED_COUNT)
                .load(Ordering::Relaxed);
            let arrangement_generation = self
                .atomic_u32_at_pub(base + T_OFF_ARRANGEMENT_GENERATION)
                .load(Ordering::Relaxed);

            let s2 = seq.load(Ordering::SeqCst);
            if s1 == s2 {
                // Recombine the split u64 only inside a successful
                // (untorn) read, per §10.6 — recombining across a torn
                // read could mix a stale `lo` with a fresh `hi` (or vice
                // versa) into a value that was never the real playhead.
                let playhead = (u64::from(hi) << 32) | u64::from(lo);
                return Some(Telemetry {
                    status_flags,
                    playhead,
                    peak: [peak0, peak1],
                    rms: [rms0, rms1],
                    block_counter,
                    applied_command_count,
                    overflow_observed_count,
                    arrangement_generation,
                });
            }
            // s1 != s2: a write happened during our read, retry.
        }
        None
    }

    /// Reads back the header fields written by `init`, for tests and for
    /// simulating the host's own startup verification (§10.1 step 5: "verify
    /// magic and layout_version... refuse to start if either differs").
    #[must_use]
    pub fn read_header(self) -> Header {
        unsafe {
            Header {
                magic: self.read_u32_plain(OFF_MAGIC),
                layout_version: self.read_u32_plain(OFF_LAYOUT_VERSION),
                sample_rate: self.read_u32_plain(OFF_SAMPLE_RATE),
                command_capacity: self.read_u32_plain(OFF_COMMAND_CAPACITY),
                command_slot_size: self.read_u32_plain(OFF_COMMAND_SLOT_SIZE),
                channel_count: self.read_u32_plain(OFF_CHANNEL_COUNT),
                command_slots_offset: self.read_u32_plain(OFF_COMMAND_SLOTS_OFFSET),
                telemetry_offset: self.read_u32_plain(OFF_TELEMETRY_OFFSET),
                render_quantum: self.read_u32_plain(OFF_RENDER_QUANTUM),
                meters_offset: self.read_u32_plain(OFF_METERS_OFFSET),
                buffer_table_offset: self.read_u32_plain(OFF_BUFFER_TABLE_OFFSET),
                arrangement_offset: self.read_u32_plain(OFF_ARRANGEMENT_OFFSET),
                max_tracks: self.read_u32_plain(OFF_MAX_TRACKS),
                max_buffers: self.read_u32_plain(OFF_MAX_BUFFERS),
                max_clips: self.read_u32_plain(OFF_MAX_CLIPS),
                effect_table_offset: self.read_u32_plain(OFF_EFFECT_TABLE_OFFSET),
            }
        }
    }

    // -- v2: meters, buffer table, arrangement tables --------------------
    //
    // Everything below that the *engine* reads was written by the main
    // thread, so it's read with Relaxed atomics rather than plain loads:
    // the ring's Release/Acquire (a `CMD_ARRANGEMENT_SWAP` is published
    // after the tables it points at) is what orders the data, and the
    // atomics keep a protocol violation from being a Rust-level data race
    // — it can make audio wrong, never undefined. Indices are masked or
    // bounds-checked so every offset stays inside SHM_BYTES.

    fn load(self, offset: usize) -> u32 {
        self.atomic_u32_at_pub(offset).load(Ordering::Relaxed)
    }

    fn store(self, offset: usize, value: u32) {
        self.atomic_u32_at_pub(offset)
            .store(value, Ordering::Relaxed);
    }

    /// Writes meter entry `index` (0 = master, `1 + slot` = track,
    /// [`INPUT_METER_INDEX`] = input). Out-of-range indices are ignored.
    pub fn write_meter(self, index: usize, peak: [f32; 2]) {
        if index > INPUT_METER_INDEX {
            return;
        }
        let off = METERS_OFFSET + index * METER_ENTRY_SIZE;
        self.store(off, peak[0].to_bits());
        self.store(off + 4, peak[1].to_bits());
    }

    /// Reads meter entry `index`; `[0, 0]` when out of range.
    #[must_use]
    pub fn read_meter(self, index: usize) -> [f32; 2] {
        if index > INPUT_METER_INDEX {
            return [0.0; 2];
        }
        let off = METERS_OFFSET + index * METER_ENTRY_SIZE;
        [
            f32::from_bits(self.load(off)),
            f32::from_bits(self.load(off + 4)),
        ]
    }

    /// Reads buffer-table entry `id`, or `None` past `MAX_BUFFERS`.
    #[must_use]
    pub fn read_buffer(self, id: u32) -> Option<BufferEntry> {
        if id >= MAX_BUFFERS {
            return None;
        }
        let off = BUFFER_TABLE_OFFSET + id as usize * BUFFER_ENTRY_SIZE;
        Some(BufferEntry {
            byte_offset: self.load(off),
            frames: self.load(off + 4),
            channels: self.load(off + 8),
        })
    }

    /// Writes buffer-table entry `id` (the main thread's job; used by
    /// tests and `oxidaw-render`). Ignored past `MAX_BUFFERS`.
    pub fn write_buffer(self, id: u32, entry: BufferEntry) {
        if id >= MAX_BUFFERS {
            return;
        }
        let off = BUFFER_TABLE_OFFSET + id as usize * BUFFER_ENTRY_SIZE;
        self.store(off, entry.byte_offset);
        self.store(off + 4, entry.frames);
        self.store(off + 8, entry.channels);
    }

    fn table_offset(table: u32) -> usize {
        ARRANGEMENT_OFFSET + (table & 1) as usize * ARRANGEMENT_TABLE_LEN
    }

    /// Clip count of arrangement table `table & 1`, clamped to `MAX_CLIPS`.
    #[must_use]
    pub fn clip_count(self, table: u32) -> u32 {
        self.load(Self::table_offset(table)).min(MAX_CLIPS)
    }

    /// Reads clip `index` of table `table & 1`, or `None` past `MAX_CLIPS`.
    #[must_use]
    pub fn read_clip(self, table: u32, index: u32) -> Option<ClipEntry> {
        if index >= MAX_CLIPS {
            return None;
        }
        let off = Self::table_offset(table) + ARRANGEMENT_HEADER_LEN + index as usize * CLIP_SIZE;
        Some(ClipEntry {
            buffer_id: self.load(off),
            track_slot: self.load(off + 4),
            start_frame: self.load(off + 8),
            length_frames: self.load(off + 12),
            source_offset_frames: self.load(off + 16),
            gain: f32::from_bits(self.load(off + 20)),
            fade_in_frames: self.load(off + 24),
            fade_out_frames: self.load(off + 28),
        })
    }

    /// The loop region `[start, end)` published with table `table & 1`
    /// (v6), or `None` when looping is off: an end not more than
    /// [`MIN_LOOP_FRAMES`] after the start.
    #[must_use]
    pub fn read_loop(self, table: u32) -> Option<(u32, u32)> {
        let base = Self::table_offset(table);
        let (start, end) = (
            self.load(base + OFF_LOOP_START),
            self.load(base + OFF_LOOP_END),
        );
        // `checked_add` makes a start near `u32::MAX` fail instead of wrap.
        start
            .checked_add(MIN_LOOP_FRAMES)
            .is_some_and(|min| end > min)
            .then_some((start, end))
    }

    /// Sets the loop region published with table `table & 1`; `None`
    /// turns looping off. The main thread's job; used by tests.
    pub fn write_loop(self, table: u32, region: Option<(u32, u32)>) {
        let base = Self::table_offset(table);
        let (start, end) = region.unwrap_or((0, 0));
        self.store(base + OFF_LOOP_START, start);
        self.store(base + OFF_LOOP_END, end);
    }

    /// Replaces table `table & 1` with `clips` (truncated to `MAX_CLIPS`).
    /// The main thread's job; used by tests and `oxidaw-render`.
    pub fn write_arrangement(self, table: u32, clips: &[ClipEntry]) {
        let base = Self::table_offset(table);
        let count = clips.len().min(MAX_CLIPS as usize);
        for (i, clip) in clips.iter().take(count).enumerate() {
            let off = base + ARRANGEMENT_HEADER_LEN + i * CLIP_SIZE;
            self.store(off, clip.buffer_id);
            self.store(off + 4, clip.track_slot);
            self.store(off + 8, clip.start_frame);
            self.store(off + 12, clip.length_frames);
            self.store(off + 16, clip.source_offset_frames);
            self.store(off + 20, clip.gain.to_bits());
            self.store(off + 24, clip.fade_in_frames);
            self.store(off + 28, clip.fade_out_frames);
        }
        self.store(base, count as u32);
    }

    // -- v3: effect tables, tempo tables ---------------------------------

    fn effect_table_offset(table: u32) -> usize {
        EFFECT_TABLE_OFFSET + (table & 1) as usize * EFFECT_TABLE_LEN
    }

    /// Record count of effect table `table & 1`, clamped to `MAX_EFFECTS`.
    #[must_use]
    pub fn effect_count(self, table: u32) -> u32 {
        self.load(Self::effect_table_offset(table)).min(MAX_EFFECTS)
    }

    /// Reads record `index` of effect table `table & 1`, or `None` past
    /// `MAX_EFFECTS`.
    #[must_use]
    pub fn read_effect(self, table: u32, index: u32) -> Option<EffectEntry> {
        if index >= MAX_EFFECTS {
            return None;
        }
        let off = Self::effect_table_offset(table)
            + EFFECT_HEADER_LEN
            + index as usize * EFFECT_RECORD_SIZE;
        Some(EffectEntry {
            instance_slot: self.load(off),
            type_id: self.load(off + 4),
            epoch: self.load(off + 8),
            chain: self.load(off + 12),
            position: self.load(off + 16),
            enabled: self.load(off + 20) != 0,
            arena_offset: self.load(off + 24),
            arena_len: self.load(off + 28),
            params: core::array::from_fn(|i| f32::from_bits(self.load(off + 32 + i * 4))),
        })
    }

    /// Replaces effect table `table & 1` with `effects` (truncated to
    /// `MAX_EFFECTS`). The main thread's job; used by tests.
    pub fn write_effects(self, table: u32, effects: &[EffectEntry]) {
        let base = Self::effect_table_offset(table);
        let count = effects.len().min(MAX_EFFECTS as usize);
        for (i, e) in effects.iter().take(count).enumerate() {
            let off = base + EFFECT_HEADER_LEN + i * EFFECT_RECORD_SIZE;
            self.store(off, e.instance_slot);
            self.store(off + 4, e.type_id);
            self.store(off + 8, e.epoch);
            self.store(off + 12, e.chain);
            self.store(off + 16, e.position);
            self.store(off + 20, u32::from(e.enabled));
            self.store(off + 24, e.arena_offset);
            self.store(off + 28, e.arena_len);
            for (j, value) in e.params.iter().enumerate() {
                self.store(off + 32 + j * 4, value.to_bits());
            }
        }
        self.store(base, count as u32);
    }

    fn tempo_table_offset(table: u32) -> usize {
        TEMPO_TABLE_OFFSET + (table & 1) as usize * TEMPO_TABLE_LEN
    }

    /// Segment count of tempo table `table & 1`, clamped to
    /// `MAX_TEMPO_SEGMENTS`.
    #[must_use]
    pub fn tempo_count(self, table: u32) -> u32 {
        self.load(Self::tempo_table_offset(table))
            .min(MAX_TEMPO_SEGMENTS)
    }

    /// Reads segment `index` of tempo table `table & 1`, or `None` past
    /// `MAX_TEMPO_SEGMENTS`.
    #[must_use]
    pub fn read_tempo(self, table: u32, index: u32) -> Option<TempoSegment> {
        if index >= MAX_TEMPO_SEGMENTS {
            return None;
        }
        let off = Self::tempo_table_offset(table)
            + TEMPO_HEADER_LEN
            + index as usize * TEMPO_SEGMENT_SIZE;
        Some(TempoSegment {
            start_frame: self.load(off),
            seconds_per_beat: f32::from_bits(self.load(off + 4)),
        })
    }

    /// Replaces tempo table `table & 1` with `segments` (truncated to
    /// `MAX_TEMPO_SEGMENTS`). The main thread's job; used by tests.
    pub fn write_tempo(self, table: u32, segments: &[TempoSegment]) {
        let base = Self::tempo_table_offset(table);
        let count = segments.len().min(MAX_TEMPO_SEGMENTS as usize);
        for (i, s) in segments.iter().take(count).enumerate() {
            let off = base + TEMPO_HEADER_LEN + i * TEMPO_SEGMENT_SIZE;
            self.store(off, s.start_frame);
            self.store(off + 4, s.seconds_per_beat.to_bits());
        }
        self.store(base, count as u32);
    }

    // -- v8: note tables --------------------------------------------------

    fn note_table_offset(table: u32) -> usize {
        NOTE_TABLE_OFFSET + (table & 1) as usize * NOTE_TABLE_LEN
    }

    /// Record count of note table `table & 1`, clamped to `MAX_NOTES`.
    #[must_use]
    pub fn note_count(self, table: u32) -> u32 {
        self.load(Self::note_table_offset(table)).min(MAX_NOTES)
    }

    /// Reads note `index` of table `table & 1`, or `None` past `MAX_NOTES`.
    #[must_use]
    pub fn read_note(self, table: u32, index: u32) -> Option<NoteEntry> {
        if index >= MAX_NOTES {
            return None;
        }
        let off = Self::note_table_offset(table) + NOTE_HEADER_LEN + index as usize * NOTE_SIZE;
        Some(NoteEntry {
            track_slot: self.load(off),
            note_id: self.load(off + 4),
            pitch: self.load(off + 8),
            velocity: f32::from_bits(self.load(off + 12)),
            start_frame: self.load(off + 16),
            length_frames: self.load(off + 20),
        })
    }

    /// Replaces note table `table & 1` with `notes` (truncated to
    /// `MAX_NOTES`). The main thread's job; used by tests and
    /// `oxidaw-render`.
    pub fn write_notes(self, table: u32, notes: &[NoteEntry]) {
        let base = Self::note_table_offset(table);
        let count = notes.len().min(MAX_NOTES as usize);
        for (i, note) in notes.iter().take(count).enumerate() {
            let off = base + NOTE_HEADER_LEN + i * NOTE_SIZE;
            self.store(off, note.track_slot);
            self.store(off + 4, note.note_id);
            self.store(off + 8, note.pitch);
            self.store(off + 12, note.velocity.to_bits());
            self.store(off + 16, note.start_frame);
            self.store(off + 20, note.length_frames);
        }
        self.store(base, count as u32);
    }

    // -- v5: click grid tables --------------------------------------------

    fn click_table_offset(table: u32) -> usize {
        CLICK_TABLE_OFFSET + (table & 1) as usize * CLICK_TABLE_LEN
    }

    /// Segment count of click grid table `table & 1`, clamped to
    /// `MAX_CLICK_SEGMENTS`.
    #[must_use]
    pub fn click_count(self, table: u32) -> u32 {
        self.load(Self::click_table_offset(table))
            .min(MAX_CLICK_SEGMENTS)
    }

    /// Reads segment `index` of click grid table `table & 1`, or `None`
    /// past `MAX_CLICK_SEGMENTS`.
    #[must_use]
    pub fn read_click(self, table: u32, index: u32) -> Option<ClickSegment> {
        if index >= MAX_CLICK_SEGMENTS {
            return None;
        }
        let off = Self::click_table_offset(table)
            + CLICK_HEADER_LEN
            + index as usize * CLICK_SEGMENT_SIZE;
        let packed = self.load(off + 4);
        // The f64 is two little-endian words; `u64::from` widens losslessly.
        let bits = u64::from(self.load(off + 8)) | (u64::from(self.load(off + 12)) << 32);
        Some(ClickSegment {
            start_frame: self.load(off),
            clicks_per_bar: packed as u16,
            first_click_in_bar: (packed >> 16) as u16,
            frames_per_click: f64::from_bits(bits),
        })
    }

    /// Replaces click grid table `table & 1` with `segments` (truncated to
    /// `MAX_CLICK_SEGMENTS`). The main thread's job; used by tests.
    pub fn write_click(self, table: u32, segments: &[ClickSegment]) {
        let base = Self::click_table_offset(table);
        let count = segments.len().min(MAX_CLICK_SEGMENTS as usize);
        for (i, s) in segments.iter().take(count).enumerate() {
            let off = base + CLICK_HEADER_LEN + i * CLICK_SEGMENT_SIZE;
            let bits = s.frames_per_click.to_bits();
            self.store(off, s.start_frame);
            self.store(
                off + 4,
                u32::from(s.clicks_per_bar) | (u32::from(s.first_click_in_bar) << 16),
            );
            self.store(off + 8, bits as u32);
            self.store(off + 12, (bits >> 32) as u32);
        }
        self.store(base, count as u32);
    }

    /// Index of the first segment of click grid table `table & 1` that
    /// starts after `frame` (binary search, at most 8 probes).
    fn click_segment_after(self, table: u32, frame: u64) -> u32 {
        let (mut lo, mut hi) = (0u32, self.click_count(table));
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let start = self.read_click(table, mid).map_or(0, |s| s.start_frame);
            if u64::from(start) <= frame {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    }

    /// The click-grid segment in effect at `frame`, if it's valid.
    #[must_use]
    pub fn click_segment_at(self, table: u32, frame: u64) -> Option<ClickSegment> {
        let after = self.click_segment_after(table, frame);
        after
            .checked_sub(1)
            .and_then(|i| self.read_click(table, i))
            .filter(ClickSegment::valid)
    }

    /// The first click at or after `frame` in click grid table `table &
    /// 1`: its frame and whether it starts a bar. `None` before the first
    /// segment or in an empty table. Malformed segments are skipped.
    #[must_use]
    pub fn next_click(self, table: u32, frame: u64) -> Option<(u64, bool)> {
        let after = self.click_segment_after(table, frame);
        // The next segment's first click, which may come before the
        // current segment's next one.
        let next_start = if after < self.click_count(table) {
            self.read_click(table, after)
                .filter(ClickSegment::valid)
                .map(|s| (u64::from(s.start_frame), s.first_click_in_bar == 0))
        } else {
            None
        };
        let Some(segment) = after
            .checked_sub(1)
            .and_then(|i| self.read_click(table, i))
            .filter(ClickSegment::valid)
        else {
            return next_start;
        };
        let (n, at) = segment.click_at_or_after(frame);
        let accent = (u64::from(segment.first_click_in_bar) + n)
            .is_multiple_of(u64::from(segment.clicks_per_bar));
        match next_start {
            Some((next, next_accent)) if next <= at => Some((next, next_accent)),
            _ => Some((at, accent)),
        }
    }

    // -- v4: capture block -----------------------------------------------

    /// Byte offset (in sample memory) of the capture record the engine
    /// should fill next, or `None` if no ring is set up or it's full. A
    /// full ring counts a drop: the engine never waits for the Worker.
    ///
    /// The offset is computed with checked arithmetic, but the region is
    /// only trusted after [`crate::engine::SampleMemory`] bounds-checks it.
    #[must_use]
    pub fn next_capture_record(self) -> Option<u32> {
        let ring_offset = self.load(OFF_CAPTURE_RING_OFFSET);
        let capacity = self.load(OFF_CAPTURE_RING_CAPACITY);
        if capacity == 0 {
            return None;
        }
        let w = self.load(OFF_CAPTURE_WRITE_INDEX);
        // Acquire: pairs with the Worker's Release store of `read_index`,
        // so the Worker has finished reading a record before we reuse it.
        let r = self
            .atomic_u32_at_pub(OFF_CAPTURE_READ_INDEX)
            .load(Ordering::Acquire);
        if w.wrapping_sub(r) >= capacity {
            self.atomic_u32_at_pub(OFF_CAPTURE_DROPPED)
                .fetch_add(1, Ordering::Relaxed);
            return None;
        }
        let record = (w % capacity).checked_mul(CAPTURE_RECORD_BYTES as u32)?;
        ring_offset.checked_add(record)
    }

    /// Publishes the record [`Self::next_capture_record`] returned.
    /// Release: the record's plain writes are visible to a Worker that
    /// Acquire-loads (in JS, `Atomics.load`s) the new index.
    pub fn commit_capture_record(self) {
        let write = self.atomic_u32_at_pub(OFF_CAPTURE_WRITE_INDEX);
        let w = write.load(Ordering::Relaxed);
        // No `Atomics.notify`: the Worker waits with a ~20 ms timeout, so
        // waking it early would only add work on the audio thread.
        write.store(w.wrapping_add(1), Ordering::Release);
    }

    /// `(write_index, read_index, dropped)`, for tests and diagnostics.
    #[must_use]
    pub fn capture_indices(self) -> (u32, u32, u32) {
        (
            self.load(OFF_CAPTURE_WRITE_INDEX),
            self.load(OFF_CAPTURE_READ_INDEX),
            self.load(OFF_CAPTURE_DROPPED),
        )
    }

    /// Sets the ring's location, as the main thread does. Only while
    /// capture is off.
    pub fn set_capture_ring(self, byte_offset: u32, capacity: u32) {
        self.store(OFF_CAPTURE_RING_OFFSET, byte_offset);
        self.store(OFF_CAPTURE_RING_CAPACITY, capacity);
    }

    /// Marks records up to `read_index` as consumed, as the Worker does.
    pub fn set_capture_read_index(self, read_index: u32) {
        self.atomic_u32_at_pub(OFF_CAPTURE_READ_INDEX)
            .store(read_index, Ordering::Release);
    }

    /// Seconds per beat at `frame` in tempo table `table & 1`: the last
    /// segment starting at or before `frame`, found by binary search (at
    /// most 10 probes). [`DEFAULT_SECONDS_PER_BEAT`] for an empty table,
    /// a frame before the first segment, or a value that isn't a positive
    /// finite number.
    #[must_use]
    pub fn seconds_per_beat_at(self, table: u32, frame: u64) -> f32 {
        let count = self.tempo_count(table);
        // Invariant: segments `< lo` start at or before `frame`; segments
        // `>= hi` start after it.
        let (mut lo, mut hi) = (0u32, count);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let start = self.read_tempo(table, mid).map_or(0, |s| s.start_frame);
            if u64::from(start) <= frame {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let Some(segment) = lo.checked_sub(1).and_then(|i| self.read_tempo(table, i)) else {
            return DEFAULT_SECONDS_PER_BEAT;
        };
        if segment.seconds_per_beat.is_finite() && segment.seconds_per_beat > 0.0 {
            segment.seconds_per_beat
        } else {
            DEFAULT_SECONDS_PER_BEAT
        }
    }
}

/// Returned by [`ShmView::push_command`] when the ring is full. Carries no
/// data (there's nothing more to say — the caller already knows what it
/// tried to push) but is a distinct type rather than `()` so `Result`'s
/// "did this succeed" reads clearly at call sites.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandRingFull;

/// Decoded header fields (§10.3), for verification/tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    /// Must equal [`MAGIC`] for the region to be considered valid.
    pub magic: u32,
    /// Must equal [`LAYOUT_VERSION`]. The host — not `oxidaw_init` — is
    /// responsible for checking this field and refusing to start on a
    /// mismatch; see [`OXIDAW_ERR_LAYOUT_VERSION`]'s doc comment.
    pub layout_version: u32,
    /// Sample rate this shared memory region was initialized for (Hz).
    pub sample_rate: u32,
    /// Number of slots in the command ring buffer.
    pub command_capacity: u32,
    /// Size in bytes of a single command slot.
    pub command_slot_size: u32,
    /// Number of audio output channels (fixed at [`NUM_CHANNELS`] for M1).
    pub channel_count: u32,
    /// Byte offset of the first command slot within the region.
    pub command_slots_offset: u32,
    /// Byte offset of the telemetry block within the region.
    pub telemetry_offset: u32,
    /// Expected AudioWorklet render quantum size in frames (usually 128).
    pub render_quantum: u32,
    /// Byte offset of the meters region (v2).
    pub meters_offset: u32,
    /// Byte offset of the sample-buffer table (v2).
    pub buffer_table_offset: u32,
    /// Byte offset of arrangement table 0 (v2).
    pub arrangement_offset: u32,
    /// [`MAX_TRACKS`] (v2).
    pub max_tracks: u32,
    /// [`MAX_BUFFERS`] (v2).
    pub max_buffers: u32,
    /// [`MAX_CLIPS`] (v2).
    pub max_clips: u32,
    /// Byte offset of effect table 0 (v3). The tempo tables follow the
    /// two effect tables.
    pub effect_table_offset: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    // A 64-byte-aligned, SHM_BYTES-long, stack-free "shared memory"
    // stand-in for tests. `repr(align(64))` on a plain array gives us the
    // same alignment guarantee production code gets from the wasm linear
    // memory layout (§10.2), without needing an allocator (this crate is
    // no_std outside of `cfg(test)` — see lib.rs — but even in tests we
    // keep this allocation-free on principle, since it's standing in for
    // memory that in production has no allocator behind it at all).
    #[repr(align(64))]
    struct Region([u8; SHM_BYTES]);

    fn new_region() -> Region {
        Region([0u8; SHM_BYTES])
    }

    unsafe fn view_of(region: &mut Region) -> ShmView {
        unsafe { ShmView::new(region.0.as_mut_ptr()) }
    }

    #[test]
    fn layout_constants_match_architecture_doc_section_10() {
        assert_eq!(SHM_MAGIC, 0x5744_584F);
        assert_eq!(LAYOUT_VERSION, 8);
        assert_eq!(COMMAND_CAPACITY, 1024);
        assert_eq!(COMMAND_SLOT_SIZE, 16);
        assert_eq!(MAX_CHANNELS, 2);
        assert_eq!(SHM_BYTES, 0x36840);
        assert_eq!(MAX_NOTES, 1024);
        assert_eq!(MAX_CLICK_SEGMENTS, 128);
        assert_eq!(MAX_EFFECTS, 256);
        assert_eq!(MAX_INSERTS, 8);
        assert_eq!(MAX_EFFECT_PARAMS, 16);
        assert_eq!(MAX_TEMPO_SEGMENTS, 1024);
        assert_eq!(MAX_TRACKS, 64);
        assert_eq!(MAX_BUFFERS, 256);
        assert_eq!(MAX_CLIPS, 1024);
        assert_eq!(RENDER_QUANTUM, 128);

        assert_eq!(OFF_MAGIC, 0x0000);
        assert_eq!(OFF_LAYOUT_VERSION, 0x0004);
        assert_eq!(OFF_SAMPLE_RATE, 0x0008);
        assert_eq!(OFF_COMMAND_CAPACITY, 0x000C);
        assert_eq!(OFF_COMMAND_SLOT_SIZE, 0x0010);
        assert_eq!(OFF_CHANNEL_COUNT, 0x0014);
        assert_eq!(OFF_COMMAND_SLOTS_OFFSET, 0x0018);
        assert_eq!(OFF_TELEMETRY_OFFSET, 0x001C);
        assert_eq!(OFF_RENDER_QUANTUM, 0x0020);
        assert_eq!(OFF_METERS_OFFSET, 0x0024);
        assert_eq!(OFF_BUFFER_TABLE_OFFSET, 0x0028);
        assert_eq!(OFF_ARRANGEMENT_OFFSET, 0x002C);
        assert_eq!(OFF_MAX_TRACKS, 0x0030);
        assert_eq!(OFF_MAX_BUFFERS, 0x0034);
        assert_eq!(OFF_MAX_CLIPS, 0x0038);
        assert_eq!(OFF_EFFECT_TABLE_OFFSET, 0x003C);

        assert_eq!(OFF_COMMAND_WRITE_INDEX, 0x0040);
        assert_eq!(OFF_COMMAND_DROPPED_COUNT, 0x0044);
        assert_eq!(OFF_COMMAND_READ_INDEX, 0x0080);

        assert_eq!(COMMAND_SLOTS_OFFSET, 0x00C0);
        assert_eq!(TELEMETRY_OFFSET, 0x40C0);

        assert_eq!(TELEMETRY_OFFSET + T_OFF_SEQ, 0x40C0);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_STATUS_FLAGS, 0x40C4);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_PLAYHEAD_LO, 0x40C8);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_PLAYHEAD_HI, 0x40CC);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_PEAK0, 0x40D0);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_PEAK1, 0x40D4);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_RMS0, 0x40D8);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_RMS1, 0x40DC);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_BLOCK_COUNTER, 0x40E0);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_APPLIED_COMMAND_COUNT, 0x40E4);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_OVERFLOW_OBSERVED_COUNT, 0x40E8);
        assert_eq!(TELEMETRY_OFFSET + T_OFF_ARRANGEMENT_GENERATION, 0x40EC);

        assert_eq!(METERS_OFFSET, 0x4100);
        assert_eq!(BUFFER_TABLE_OFFSET, 0x4500);
        assert_eq!(ARRANGEMENT_OFFSET, 0x5500);
        assert_eq!(ARRANGEMENT_OFFSET + ARRANGEMENT_TABLE_LEN, 0xD540);
        assert_eq!(ARRANGEMENT_OFFSET + OFF_LOOP_START, 0x5504);
        assert_eq!(ARRANGEMENT_OFFSET + OFF_LOOP_END, 0x5508);
        assert_eq!(MIN_LOOP_FRAMES, 128);
        assert_eq!(EFFECT_TABLE_OFFSET, 0x15580);
        assert_eq!(EFFECT_TABLE_OFFSET + EFFECT_TABLE_LEN, 0x1D5C0);
        assert_eq!(TEMPO_TABLE_OFFSET, 0x25600);
        assert_eq!(TEMPO_TABLE_OFFSET + TEMPO_TABLE_LEN, 0x27640);
        assert_eq!(TEMPO_TABLE_OFFSET + 2 * TEMPO_TABLE_LEN, CAPTURE_OFFSET);
        assert_eq!(CAPTURE_OFFSET, 0x29680);
        assert_eq!(OFF_CAPTURE_READ_INDEX, 0x296C0);
        assert_eq!(OFF_CAPTURE_RING_OFFSET, 0x29700);
        assert_eq!(OFF_CAPTURE_RING_CAPACITY, 0x29704);
        assert_eq!(CAPTURE_OFFSET + CAPTURE_LEN, CLICK_TABLE_OFFSET);
        assert_eq!(INPUT_METER_INDEX, 65);
        assert_eq!(CLICK_TABLE_OFFSET, 0x29740);
        assert_eq!(CLICK_TABLE_OFFSET + CLICK_TABLE_LEN, 0x29F80);
        assert_eq!(CLICK_TABLE_OFFSET + 2 * CLICK_TABLE_LEN, NOTE_TABLE_OFFSET);
        assert_eq!(NOTE_TABLE_OFFSET, 0x2A7C0);
        assert_eq!(NOTE_TABLE_LEN, 0x6040);
        assert_eq!(NOTE_TABLE_OFFSET + 2 * NOTE_TABLE_LEN, SHM_BYTES);
        assert_eq!(CMD_METRONOME, 7);
        assert_eq!(CMD_METRONOME_GAIN, 8);
        assert_eq!(CMD_SETTLE, 9);
        assert_eq!(COUNTING_IN, 0x10);
    }

    #[test]
    fn init_writes_expected_header_and_ready_flag() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        let h = view.read_header();
        assert_eq!(h.magic, SHM_MAGIC);
        assert_eq!(h.layout_version, LAYOUT_VERSION);
        assert_eq!(h.sample_rate, 48_000);
        assert_eq!(h.command_capacity, COMMAND_CAPACITY);
        assert_eq!(h.command_slot_size, COMMAND_SLOT_SIZE);
        assert_eq!(h.channel_count, MAX_CHANNELS);
        assert_eq!(h.command_slots_offset, COMMAND_SLOTS_OFFSET as u32);
        assert_eq!(h.telemetry_offset, TELEMETRY_OFFSET as u32);
        assert_eq!(h.render_quantum, RENDER_QUANTUM);
        assert_eq!(h.meters_offset, METERS_OFFSET as u32);
        assert_eq!(h.buffer_table_offset, BUFFER_TABLE_OFFSET as u32);
        assert_eq!(h.arrangement_offset, ARRANGEMENT_OFFSET as u32);
        assert_eq!(h.max_tracks, MAX_TRACKS);
        assert_eq!(h.max_buffers, MAX_BUFFERS);
        assert_eq!(h.max_clips, MAX_CLIPS);
        assert_eq!(h.effect_table_offset, EFFECT_TABLE_OFFSET as u32);

        let t = view
            .read_telemetry()
            .expect("untorn read of freshly-initialized telemetry");
        assert_eq!(t.status_flags, ENGINE_READY);
        assert_eq!(t.playhead, 0);
    }

    #[test]
    fn push_then_drain_round_trips_a_command() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        let cmd = Command {
            tag: CMD_SET_FREQUENCY,
            target_id: 0,
            value: 880.0,
            sample_offset: 12,
        };
        view.push_command(cmd).expect("ring should have room");

        let mut received = Vec::new();
        let applied = view.drain_commands(|c| received.push(c));

        assert_eq!(applied, 1);
        assert_eq!(received, vec![cmd]);
    }

    #[test]
    fn drain_on_empty_ring_applies_nothing() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        let applied = view.drain_commands(|_| panic!("should not be called"));
        assert_eq!(applied, 0);
    }

    #[test]
    fn preserves_fifo_order_across_many_commands() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        for i in 0..50 {
            view.push_command(Command {
                tag: CMD_SET_GAIN,
                target_id: 0,
                value: i as f32,
                sample_offset: 0,
            })
            .unwrap();
        }
        let mut received = Vec::new();
        let applied = view.drain_commands(|c| received.push(c.value));
        assert_eq!(applied, 50);
        assert_eq!(received, (0..50).map(|i| i as f32).collect::<Vec<_>>());
    }

    #[test]
    fn full_ring_drops_and_counts_without_blocking() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        for _ in 0..COMMAND_CAPACITY {
            view.push_command(Command {
                tag: CMD_NOOP,
                target_id: 0,
                value: 0.0,
                sample_offset: 0,
            })
            .unwrap();
        }
        // Ring is now full (write - read == capacity); one more must drop.
        let result = view.push_command(Command {
            tag: CMD_NOOP,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        });
        assert_eq!(result, Err(CommandRingFull));
        assert_eq!(view.dropped_count(), 1);

        // Draining frees capacity back up for more pushes (ring, not a
        // one-shot buffer).
        let applied = view.drain_commands(|_| {});
        assert_eq!(applied, COMMAND_CAPACITY);
        view.push_command(Command {
            tag: CMD_NOOP,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .expect("should have room again after draining");
    }

    #[test]
    fn index_wraparound_is_handled_via_unsigned_subtraction() {
        // Exercise the free-running counter past a few multiples of
        // capacity to make sure slot indexing and the used-capacity
        // check stay correct after wrapping through several laps — not
        // simulating an actual u32::MAX wrap (that would take 4 billion
        // pushes), but several laps around the ring exercises the same
        // `index & (capacity - 1)` masking logic identically, since that
        // masking is what actually matters here (the wraparound-safety of
        // `wrapping_sub` on the full u32 range is a property of unsigned
        // arithmetic, not something a loop needs to empirically prove).
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        let mut total_received = 0u32;
        for lap in 0..5u32 {
            for i in 0..COMMAND_CAPACITY {
                view.push_command(Command {
                    tag: CMD_SET_GAIN,
                    target_id: lap,
                    value: i as f32,
                    sample_offset: 0,
                })
                .unwrap();
            }
            let applied = view.drain_commands(|_| {});
            assert_eq!(applied, COMMAND_CAPACITY);
            total_received += applied;
        }
        assert_eq!(total_received, COMMAND_CAPACITY * 5);
    }

    #[test]
    fn telemetry_round_trips_all_fields_including_split_u64_playhead() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        let t = Telemetry {
            status_flags: ENGINE_READY | PLAYING,
            playhead: 0x0102_0304_0506_0708,
            peak: [0.5, -0.25],
            rms: [0.1, 0.2],
            block_counter: 42,
            applied_command_count: 7,
            overflow_observed_count: 0,
            arrangement_generation: 9,
        };
        view.write_telemetry(&t);
        let read_back = view.read_telemetry().expect("untorn read");
        assert_eq!(read_back, t);
    }

    #[test]
    fn read_telemetry_never_returns_a_torn_playhead_under_interleaved_writes() {
        // A single-threaded stress test standing in for concurrent
        // producer/consumer access: interleave partial writes with reads
        // by hand (we can't spin up real OS threads in a no_std-adjacent
        // crate's plain `cargo test`, and don't need to — the property
        // under test is "does the seqlock's odd/even protocol correctly
        // signal torn-ness", which doesn't require true concurrency to
        // exercise: it requires observing the state *between* the two seq
        // stores in `write_telemetry`, which we can do directly here.
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        for i in 0..1000u64 {
            // Simulate "mid-write": manually set seq to odd and write a
            // recognizably-inconsistent lo/hi pair (as if a write were
            // interrupted between the two halves), then confirm a reader
            // correctly refuses to return it.
            let seq_atomic = view.atomic_u32_at_pub(TELEMETRY_OFFSET + T_OFF_SEQ);
            let s = seq_atomic.load(Ordering::SeqCst); // even, per the seqlock invariant between writes.
            seq_atomic.store(s + 1, Ordering::SeqCst); // force odd: "write in progress".
            unsafe {
                view.write_u32_plain(TELEMETRY_OFFSET + T_OFF_PLAYHEAD_LO, i as u32);
                // Deliberately do NOT write playhead_hi yet — this is the
                // torn state a real reader must never observe as valid.
            }
            assert_eq!(
                view.read_telemetry(),
                None,
                "reader must refuse a torn (odd-seq) read, iteration {i}"
            );

            // Restore the pre-corruption even value before performing a
            // real write: `write_telemetry` always assumes it starts from
            // a stable (even) state and advances by exactly +1 then +1
            // again, so leaving `seq` at the manually-forced odd value
            // here would desync its parity forever after (it would end
            // every subsequent write on an odd value instead of even).
            // This reset is test-harness bookkeeping only, standing in for
            // what would, in production, simply be "the write that was
            // actually in progress completes normally."
            seq_atomic.store(s, Ordering::SeqCst);

            // Now perform a real, complete write and confirm a normal
            // read succeeds and recombines correctly.
            view.write_telemetry(&Telemetry {
                playhead: i,
                ..Telemetry::default()
            });
            let t = view
                .read_telemetry()
                .expect("untorn read after a complete write");
            assert_eq!(t.playhead, i);
        }
    }

    #[test]
    fn capture_ring_hands_out_records_until_full_then_counts_drops() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);
        assert_eq!(view.next_capture_record(), None); // no ring yet.

        view.set_capture_ring(0x10_000, 3);
        let record = CAPTURE_RECORD_BYTES as u32;
        for i in 0..3 {
            assert_eq!(view.next_capture_record(), Some(0x10_000 + i * record));
            view.commit_capture_record();
        }
        assert_eq!(view.next_capture_record(), None);
        assert_eq!(view.capture_indices(), (3, 0, 1));

        // The Worker consumes two; the write index wraps to slot 0.
        view.set_capture_read_index(2);
        assert_eq!(view.next_capture_record(), Some(0x10_000));
        view.commit_capture_record();
        assert_eq!(view.next_capture_record(), Some(0x10_000 + record));
    }

    #[test]
    fn capture_indices_survive_u32_wraparound() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);
        view.set_capture_ring(0, 4);
        view.store(OFF_CAPTURE_WRITE_INDEX, u32::MAX);
        view.set_capture_read_index(u32::MAX - 4);
        // write - read == 4 == capacity: full, even across the wrap.
        assert_eq!(view.next_capture_record(), None);
        view.set_capture_read_index(u32::MAX);
        assert_eq!(
            view.next_capture_record(),
            Some((u32::MAX % 4) * CAPTURE_RECORD_BYTES as u32)
        );
        view.commit_capture_record();
        assert_eq!(view.capture_indices().0, 0);
    }

    #[test]
    fn meters_round_trip_and_ignore_out_of_range() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        view.write_meter(0, [0.5, 0.25]);
        view.write_meter(MAX_TRACKS as usize, [1.0, 0.75]);
        view.write_meter(INPUT_METER_INDEX, [0.125, 0.0625]);
        view.write_meter(INPUT_METER_INDEX + 1, [9.0, 9.0]); // ignored.
        assert_eq!(view.read_meter(0), [0.5, 0.25]);
        assert_eq!(view.read_meter(MAX_TRACKS as usize), [1.0, 0.75]);
        assert_eq!(view.read_meter(INPUT_METER_INDEX), [0.125, 0.0625]);
        assert_eq!(view.read_meter(INPUT_METER_INDEX + 1), [0.0, 0.0]);
        // The last meter ends before the buffer table starts.
        const {
            assert!(
                METERS_OFFSET + (INPUT_METER_INDEX + 1) * METER_ENTRY_SIZE <= BUFFER_TABLE_OFFSET
            )
        };
    }

    #[test]
    fn buffer_table_round_trips_and_rejects_out_of_range_ids() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        let entry = BufferEntry {
            byte_offset: 0x0100_0000,
            frames: 48_000,
            channels: 2,
        };
        view.write_buffer(MAX_BUFFERS - 1, entry);
        assert_eq!(view.read_buffer(MAX_BUFFERS - 1), Some(entry));
        assert_eq!(view.read_buffer(0), Some(BufferEntry::default()));
        assert_eq!(view.read_buffer(MAX_BUFFERS), None);
    }

    #[test]
    fn the_loop_region_is_per_table_and_off_when_too_short() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);
        assert_eq!(view.read_loop(0), None, "zeroed means off");

        view.write_loop(1, Some((1000, 5000)));
        assert_eq!(view.read_loop(1), Some((1000, 5000)));
        assert_eq!(view.read_loop(0), None);
        view.write_arrangement(1, &[]);
        assert_eq!(
            view.read_loop(1),
            Some((1000, 5000)),
            "clips don't touch it"
        );

        view.write_loop(0, Some((1000, 1000 + MIN_LOOP_FRAMES)));
        assert_eq!(view.read_loop(0), None);
        view.write_loop(0, Some((5000, 1000)));
        assert_eq!(view.read_loop(0), None);
        view.write_loop(0, Some((u32::MAX - 10, u32::MAX)));
        assert_eq!(view.read_loop(0), None);
        view.write_loop(1, None);
        assert_eq!(view.read_loop(1), None);
    }

    #[test]
    fn arrangement_tables_are_independent() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        let clip = ClipEntry {
            buffer_id: 3,
            track_slot: 1,
            start_frame: 100,
            length_frames: 200,
            source_offset_frames: 50,
            gain: 0.5,
            fade_in_frames: 10,
            fade_out_frames: 20,
        };
        view.write_arrangement(1, &[clip, clip]);
        assert_eq!(view.clip_count(0), 0);
        assert_eq!(view.clip_count(1), 2);
        assert_eq!(view.clip_count(3), 2, "table index is taken mod 2");
        assert_eq!(view.read_clip(1, 1), Some(clip));
        assert_eq!(view.read_clip(1, MAX_CLIPS), None);

        // The very last clip slot of table 1 is the last bytes of the block.
        let last = ClipEntry {
            buffer_id: 7,
            ..clip
        };
        let full = [last; MAX_CLIPS as usize];
        view.write_arrangement(1, &full);
        assert_eq!(view.read_clip(1, MAX_CLIPS - 1), Some(last));
        assert_eq!(view.clip_count(0), 0);
    }

    #[test]
    fn v1_region_is_unchanged_by_v2() {
        // The fallback stub still writes a v1 block; every v1 offset a
        // reader uses must mean the same thing in v2.
        assert_eq!(COMMAND_SLOTS_OFFSET + COMMAND_SLOTS_LEN, TELEMETRY_OFFSET);
        assert_eq!(TELEMETRY_OFFSET + TELEMETRY_LEN, 0x4100);
        assert_eq!(METERS_OFFSET, 0x4100);
    }

    #[test]
    fn effect_tables_round_trip_and_are_independent() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        let mut entry = EffectEntry {
            instance_slot: 255,
            type_id: 2,
            epoch: 7,
            chain: 64,
            position: 7,
            enabled: true,
            arena_offset: 0x0200_0000,
            arena_len: 96_000,
            params: [0.0; MAX_EFFECT_PARAMS],
        };
        entry.params[15] = -3.5;
        view.write_effects(1, &[entry]);
        assert_eq!(view.effect_count(0), 0);
        assert_eq!(view.effect_count(1), 1);
        assert_eq!(view.read_effect(1, 0), Some(entry));
        assert_eq!(view.read_effect(1, MAX_EFFECTS), None);

        // The last record of table 1 ends where the tempo tables begin.
        let full = [entry; MAX_EFFECTS as usize];
        view.write_effects(1, &full);
        assert_eq!(view.read_effect(1, MAX_EFFECTS - 1), Some(entry));
        assert_eq!(view.tempo_count(0), 0);
        assert_eq!(view.effect_count(0), 0);
    }

    #[test]
    fn click_segments_round_trip() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);
        let segment = ClickSegment {
            start_frame: 12_345,
            clicks_per_bar: 7,
            first_click_in_bar: 3,
            frames_per_click: 20_571.428_571_428_57,
        };
        view.write_click(1, &[segment]);
        assert_eq!(view.click_count(1), 1);
        assert_eq!(view.click_count(0), 0);
        assert_eq!(view.read_click(1, 0), Some(segment));
        assert_eq!(view.read_click(1, MAX_CLICK_SEGMENTS), None);
    }

    #[test]
    fn notes_round_trip_in_their_own_table() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);
        let note = NoteEntry {
            track_slot: 3,
            note_id: 9,
            pitch: 60,
            velocity: 0.75,
            start_frame: 48_000,
            length_frames: 24_000,
        };
        view.write_notes(1, &[note]);
        assert_eq!(view.note_count(1), 1);
        assert_eq!(view.note_count(0), 0);
        assert_eq!(view.read_note(1, 0), Some(note));
        assert_eq!(view.read_note(1, MAX_NOTES), None);
        // The neighbouring tables are untouched.
        assert_eq!(view.click_count(1), 0);
        assert_eq!(view.clip_count(1), 0);
    }

    #[test]
    fn next_click_follows_the_grid_across_segments() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);
        assert_eq!(view.next_click(0, 0), None);
        // 4/4 at 120 BPM (24 000 frames a click) for two bars, then 6/8 at
        // a period that doesn't divide evenly, starting mid-bar.
        view.write_click(
            0,
            &[
                ClickSegment {
                    start_frame: 1000,
                    clicks_per_bar: 4,
                    first_click_in_bar: 0,
                    frames_per_click: 24_000.0,
                },
                ClickSegment {
                    start_frame: 193_000,
                    clicks_per_bar: 6,
                    first_click_in_bar: 2,
                    frames_per_click: 10_000.0 / 3.0,
                },
            ],
        );
        assert_eq!(view.next_click(0, 0), Some((1000, true)), "before the grid");
        assert_eq!(view.next_click(0, 1000), Some((1000, true)));
        assert_eq!(view.next_click(0, 1001), Some((25_000, false)));
        assert_eq!(view.next_click(0, 97_000), Some((97_000, true)), "bar 2");
        // The first segment's click at 193 000 would be click 8; the new
        // segment starts there instead, on click 2 of its bar.
        assert_eq!(view.next_click(0, 169_001), Some((193_000, false)));
        // Click n of the second segment at 193 000 + round(n × 3333.33).
        assert_eq!(view.next_click(0, 193_001), Some((196_333, false)));
        assert_eq!(view.next_click(0, 196_334), Some((199_667, false)));
        assert_eq!(view.next_click(0, 199_668), Some((203_000, false)));
        // Click 4 of the segment is click 0 of the next bar.
        assert_eq!(view.next_click(0, 203_001), Some((206_333, true)));
        assert_eq!(view.next_click(1, 5000), None, "the other table is empty");

        // A malformed segment is skipped rather than trusted.
        view.write_click(
            1,
            &[ClickSegment {
                start_frame: 0,
                clicks_per_bar: 0,
                first_click_in_bar: 0,
                frames_per_click: 1.0,
            }],
        );
        assert_eq!(view.next_click(1, 5000), None);
        assert_eq!(view.click_segment_at(1, 5000), None);
    }

    #[test]
    fn tempo_lookup_finds_the_segment_in_effect() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(48_000);

        assert_eq!(view.seconds_per_beat_at(0, 1000), DEFAULT_SECONDS_PER_BEAT);
        let segments = [
            TempoSegment {
                start_frame: 0,
                seconds_per_beat: 0.6,
            },
            TempoSegment {
                start_frame: 48_000,
                seconds_per_beat: 0.4,
            },
            TempoSegment {
                start_frame: 96_000,
                seconds_per_beat: f32::NAN,
            },
        ];
        view.write_tempo(0, &segments);
        assert_eq!(view.seconds_per_beat_at(0, 0), 0.6);
        assert_eq!(view.seconds_per_beat_at(0, 47_999), 0.6);
        assert_eq!(view.seconds_per_beat_at(0, 48_000), 0.4);
        assert_eq!(view.seconds_per_beat_at(0, 95_999), 0.4);
        assert_eq!(
            view.seconds_per_beat_at(0, 1 << 40),
            DEFAULT_SECONDS_PER_BEAT,
            "a bad value falls back"
        );
        assert_eq!(view.seconds_per_beat_at(1, 0), DEFAULT_SECONDS_PER_BEAT);

        let full = [segments[1]; MAX_TEMPO_SEGMENTS as usize];
        view.write_tempo(1, &full);
        assert_eq!(
            view.read_tempo(1, MAX_TEMPO_SEGMENTS - 1),
            Some(segments[1])
        );
        assert_eq!(view.read_tempo(1, MAX_TEMPO_SEGMENTS), None);
        assert_eq!(view.seconds_per_beat_at(1, 10), DEFAULT_SECONDS_PER_BEAT);
        assert_eq!(view.seconds_per_beat_at(1, 48_000), 0.4);
    }
}

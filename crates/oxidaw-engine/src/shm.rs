//! The shared-memory control block: byte-exact implementation of
//! `docs/ARCHITECTURE.md` §10 ("Shared-memory layout", layout v1, frozen).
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
pub const LAYOUT_VERSION: u32 = 1;
/// Must stay a power of two — the SPSC index math (`index & (capacity-1)`)
/// depends on it.
pub const COMMAND_CAPACITY: u32 = 1024;
/// Bytes per command slot: `tag`, `target_id`, `value`, `sample_offset`,
/// each a 4-byte field (§10.5).
pub const COMMAND_SLOT_SIZE: u32 = 16;
/// Fixed channel count for layout v1 (stereo).
pub const MAX_CHANNELS: u32 = 2;
/// Total size of the control block. `0x4100`.
pub const SHM_BYTES: usize = 16640;
/// The engine renders in fixed 128-frame quanta (Web Audio's native
/// render quantum), independent of whatever block size a native host might
/// choose to call `process_block` with — see [`crate::Engine::process_block`].
pub const RENDER_QUANTUM: u32 = 128;

const _: () = assert!(COMMAND_CAPACITY.is_power_of_two());
const _: () = assert!(
    HEADER_LEN + PRODUCER_LEN + CONSUMER_LEN + COMMAND_SLOTS_LEN + TELEMETRY_LEN == SHM_BYTES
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
/// Starts the transport. `target_id`/`value` ignored.
pub const CMD_TRANSPORT_PLAY: u32 = 1;
/// Stops the transport. `target_id`/`value` ignored.
pub const CMD_TRANSPORT_STOP: u32 = 2;
/// Sets the oscillator's target frequency, in Hz. `target_id` is the voice
/// id (`0` at M1); `value` is clamped to `[20, 20000]` by the engine.
pub const CMD_SET_FREQUENCY: u32 = 3;
/// Sets the oscillator's target gain, as **linear** amplitude in `[0, 1]`
/// (not dB — the UI converts before writing, per §10.5).
pub const CMD_SET_GAIN: u32 = 4;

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

/// Engine has been initialized via `oxidaw_init` and is ready to process.
pub const ENGINE_READY: u32 = 0x1;
/// Transport is currently running.
pub const PLAYING: u32 = 0x2;
/// A producer-side command drop has been observed at least once (sticky).
pub const COMMAND_RING_OVERFLOW_SEEN: u32 = 0x4;
/// `abs(sample) >= 1.0` somewhere in the most recently rendered block.
pub const OUTPUT_CLIPPED: u32 = 0x8;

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
            for off in (0x0024..HEADER_LEN).step_by(4) {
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
            }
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
        assert_eq!(LAYOUT_VERSION, 1);
        assert_eq!(COMMAND_CAPACITY, 1024);
        assert_eq!(COMMAND_SLOT_SIZE, 16);
        assert_eq!(MAX_CHANNELS, 2);
        assert_eq!(SHM_BYTES, 0x4100);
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
}

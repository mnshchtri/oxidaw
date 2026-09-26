//! Raw `extern "C"` ABI surface for the realtime `AudioWorkletProcessor`,
//! per `docs/adr/0001-audio-runtime-wasm-audioworklet.md` (ADR-0001) and
//! `docs/ARCHITECTURE.md` §10 (shared-memory layout v2, ADR-0009).
//!
//! # `no_std` only for the wasm32 target
//!
//! Unlike `oxidaw-dsp`/`oxidaw-engine` (which are `no_std` for *every*
//! non-test build, native included, because they're plain `rlib`s that
//! never actually reach a final link step until something else links
//! them), this crate is also compiled as a `cdylib`. A native `cdylib`
//! build (`cargo build -p oxidaw-wasm` with no `--target`) performs a real
//! link, which would need us to hand-supply a `#[panic_handler]` (and,
//! under the workspace's default `panic = "unwind"` dev/release profile,
//! the unstable `eh_personality` lang item too) for no good reason —
//! native `std` is perfectly capable of giving us both today, and the
//! *only* actual reason for `no_std` here is that the prebuilt
//! `wasm32-unknown-unknown` `std`/`core` shipped with stable Rust is not
//! built with `+atomics` support (see `.cargo/config.toml`). So `no_std`
//! is gated on `target_arch = "wasm32"` specifically, not on "not test"
//! alone.
#![cfg_attr(all(not(test), target_arch = "wasm32"), no_std)]
#![warn(missing_docs)]

use core::cell::UnsafeCell;
use core::mem::MaybeUninit;
use core::sync::atomic::{AtomicBool, Ordering};

use oxidaw_engine::engine::SampleMemory;
use oxidaw_engine::shm::{
    self, ShmView, OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED, OXIDAW_OK, SHM_ALIGN, SHM_BYTES,
};
use oxidaw_engine::Engine;

// Re-exported so a caller (or our own tests) can name `Telemetry` without
// a second `use` of `oxidaw_engine::shm`; not required by the ADR, just
// convenient for anyone testing against this crate directly.
pub use oxidaw_engine::shm::Telemetry;

/// Required by `#![no_std]` (only in force for the wasm32, non-test build
/// — see the module docs above): with no `std` there is no default
/// panic runtime to hand a caught panic to, so the linker needs *some*
/// `#[panic_handler]` to resolve to, even though the workspace-wide rule
/// is that real-time code must never panic in the first place. This
/// exists purely to satisfy that linker requirement, not as a "handled"
/// panic path — reaching it means a real-time-safety bug slipped past
/// every other precaution, and there is nothing safe left to do but
/// trap immediately. `core::arch::wasm32::unreachable()` compiles to the
/// wasm `unreachable` instruction, which halts execution and surfaces to
/// the host as a catchable `WebAssembly.RuntimeError` — that is strictly
/// better here than looping forever (which would silently peg the audio
/// thread at 100% CPU with no signal anything went wrong).
#[cfg(all(not(test), target_arch = "wasm32"))]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Fixed AudioWorklet render quantum this ABI supports per `oxidaw_process`
/// call (§10.3's `render_quantum` header field, always `128` in layout v1).
/// `oxidaw_process` defensively clamps `num_frames` to this so a
/// misbehaving caller can never make us write past the static audio
/// buffers below — real-time code must never trust its inputs enough to
/// skip a bounds check, but the check itself must be O(1) and
/// branch-only (no allocation), which `.min()` is.
pub const MAX_FRAMES_PER_BLOCK: u32 = shm::RENDER_QUANTUM;

/// Number of `f32` samples in each of the interleaved audio scratch
/// buffers (`MAX_FRAMES_PER_BLOCK` frames × `oxidaw_engine::engine::NUM_CHANNELS`).
const AUDIO_BUFFER_LEN: usize = MAX_FRAMES_PER_BLOCK as usize * oxidaw_engine::engine::NUM_CHANNELS;

// ---------------------------------------------------------------------
// Static state
//
// This crate has exactly one instance of everything below: one
// AudioWorkletProcessor per graph node, running on one dedicated audio
// thread, per ADR-0001. There is no scenario (today) where two `Engine`s
// or two control blocks coexist in the same wasm instance, so "one
// `static`, no allocator, no registry" is the simplest correct design —
// see ADR-0001's "no heap allocation in the realtime path" consequence.
// ---------------------------------------------------------------------

/// Wraps the raw byte storage for the §10 control block behind an
/// `UnsafeCell` so we can hand out a raw `*mut u8` to it without ever
/// forming a `&mut` to memory that JS is concurrently reading/writing —
/// the same reasoning `ShmView` itself documents for why it stores a raw
/// pointer, not a reference. `#[repr(align(64))]` matches §10.2's
/// required base-pointer alignment (`SHM_ALIGN`) so `oxidaw_shm_ptr()`
/// never needs a runtime alignment check on its own output.
#[repr(align(64))]
struct ControlBlock(UnsafeCell<[u8; SHM_BYTES]>);

// SAFETY: The only aliasing that ever happens to this static is exactly
// the aliasing §10 is designed around (JS on the main thread, this crate
// on the audio thread, touching the same bytes without Rust-visible
// borrows) — every read/write to it goes through `ShmView`'s atomics or
// through `oxidaw_init`'s documented "no concurrent reader yet" window.
// `Sync` here is an honest description of that protocol, not a loophole
// around it.
unsafe impl Sync for ControlBlock {}

static CONTROL_BLOCK: ControlBlock = ControlBlock(UnsafeCell::new([0u8; SHM_BYTES]));

/// Interleaved `f32` scratch buffer backing `oxidaw_audio_in_ptr()` /
/// `oxidaw_audio_out_ptr()`. Plain `f32`, not atomics: unlike the §10
/// control block, this memory is *not* shared concurrently — JS only
/// touches it (copying in/out of the real `AudioWorkletProcessor.process()`
/// arrays) in the gap between two `oxidaw_process` calls on the very same
/// thread, per ADR-0001's synchronous `process()` callback model, so
/// plain reads/writes are sound.
struct AudioBuffer(UnsafeCell<[f32; AUDIO_BUFFER_LEN]>);

// SAFETY: same single-threaded-turn-taking argument as the doc comment on
// `AudioBuffer` above — there is never a moment where two threads touch
// this concurrently, only "the audio thread, then JS, then the audio
// thread again," so no data race is possible despite the raw aliasing.
unsafe impl Sync for AudioBuffer {}

static AUDIO_IN: AudioBuffer = AudioBuffer(UnsafeCell::new([0.0; AUDIO_BUFFER_LEN]));
static AUDIO_OUT: AudioBuffer = AudioBuffer(UnsafeCell::new([0.0; AUDIO_BUFFER_LEN]));

/// Holds the single `Engine` instance once `oxidaw_init` has run.
/// Uninitialized (not a lazily-`Default`-constructed `Engine`) because
/// `Engine::new` needs a real `sample_rate`, which we don't have until
/// `oxidaw_init` is called — there is deliberately no "engine with a
/// fake sample rate" state. [`READY`] says whether it has been written.
///
/// `MaybeUninit` rather than `Option`: `Option<Engine>`'s `None` is
/// encoded in a niche inside `Engine` (a spare enum tag), so the static's
/// initial value isn't all zeros, and the linker then stores the whole
/// ~200 KB `Engine` image in the wasm data segment. An uninitialized
/// static needs no bytes in the file.
struct EngineCell(UnsafeCell<MaybeUninit<Engine>>);

// SAFETY: `oxidaw_init` is documented (per ADR-0001 step 3) to be called
// exactly once, synchronously, before the worklet's `process()` (hence
// `oxidaw_process`) is ever invoked — so every write to this cell
// happens-before every read of it in the *program order* the host is
// contractually required to follow. `READY` (below) is the actual
// cross-call synchronization primitive that makes that happens-before
// relationship visible to the compiler/hardware, not this `unsafe impl`
// by itself.
unsafe impl Sync for EngineCell {}

static ENGINE: EngineCell = EngineCell(UnsafeCell::new(MaybeUninit::uninit()));

/// Set by `oxidaw_init` on success, checked by `oxidaw_process`. `Acquire`/
/// `Release` (not `Relaxed`) because this is the one place this crate
/// actually needs a happens-before edge from Rust's memory model itself:
/// everything `oxidaw_init` wrote to `ENGINE`/`CONTROL_BLOCK` above must
/// be visible to whichever call reads `READY == true` and then
/// dereferences `ENGINE`, even though in practice both calls happen on
/// the same `AudioWorkletGlobalScope` thread (defense in depth against a
/// future change that calls `oxidaw_process` from elsewhere).
static READY: AtomicBool = AtomicBool::new(false);

// ---------------------------------------------------------------------
// §10.1 — shared memory discovery
// ---------------------------------------------------------------------

/// Returns the address of the statically-reserved §10 control block
/// inside this module's own linear memory. The host must call this once
/// (per ADR-0001 step 3) and pass the result back into [`oxidaw_init`].
#[no_mangle]
pub extern "C" fn oxidaw_shm_ptr() -> *mut u8 {
    // SAFETY: `UnsafeCell::get` never dereferences, just hands back the
    // interior pointer; no aliasing rule is violated by *obtaining* it,
    // only by misusing what it points to (governed by the SAFETY note on
    // `ControlBlock`/`ShmView` above).
    CONTROL_BLOCK.0.get().cast::<u8>()
}

/// Length in bytes of the region `oxidaw_shm_ptr()` points to
/// (equal to `oxidaw_engine::shm::SHM_BYTES`).
#[no_mangle]
pub extern "C" fn oxidaw_shm_len() -> u32 {
    SHM_BYTES as u32
}

/// Returns the address of the interleaved `f32` input scratch buffer for
/// [`oxidaw_process`]'s `ptr_in` argument. Exported since M1 so the ABI
/// didn't change shape when recording (ADR-0012, layout v4) started
/// reading it: the worklet copies the audio input here before each call.
#[no_mangle]
pub extern "C" fn oxidaw_audio_in_ptr() -> *mut f32 {
    AUDIO_IN.0.get().cast::<f32>()
}

/// Returns the address of the interleaved `f32` output scratch buffer for
/// [`oxidaw_process`]'s `ptr_out` argument. The host must call this once
/// and pass the result back into every `oxidaw_process` call, exactly as
/// it does for `oxidaw_shm_ptr()`/`oxidaw_init`.
#[no_mangle]
pub extern "C" fn oxidaw_audio_out_ptr() -> *mut f32 {
    AUDIO_OUT.0.get().cast::<f32>()
}

// ---------------------------------------------------------------------
// §10.1 — oxidaw_init
// ---------------------------------------------------------------------

/// Initializes the engine and the shared-memory control block.
///
/// `ring_buffer_ptr`/`ring_buffer_len` are expected to be exactly the
/// values returned by [`oxidaw_shm_ptr`]/[`oxidaw_shm_len`] — per §10.1,
/// "the pointer is still passed in by the host, it just originates from
/// the module rather than from a host-side allocator." `sample_rate` is
/// the `AudioContext`'s sample rate (e.g. `48000.0`).
///
/// Returns `0` (`oxidaw_engine::shm::OXIDAW_OK`) on success, or
/// `OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED` (`-1`) if `ring_buffer_len` is
/// too small or `ring_buffer_ptr` isn't `SHM_ALIGN`-aligned. See
/// `docs/dsp/wasm-abi.md` for why the `-2` (`OXIDAW_ERR_LAYOUT_VERSION`)
/// path documented in §10.1 is currently unreachable from this function.
///
/// # Safety
/// `ring_buffer_ptr` must, if this call is to succeed at all, point to
/// memory the caller actually owns for at least `ring_buffer_len` bytes.
/// Marked `unsafe` (even though `#[no_mangle] extern "C"` functions are
/// always callable from outside Rust's safety net regardless) so that
/// any *Rust* caller — this crate's own tests included — states that
/// contract explicitly at the call site, per Clippy's
/// `not_unsafe_ptr_arg_deref` lint; a bogus pointer with a large enough
/// claimed length is still a caller bug this function cannot detect,
/// which is the raw-ABI boundary's inherent trust requirement, exactly
/// as ADR-0001 accepts for this crate's entire surface.
#[no_mangle]
pub unsafe extern "C" fn oxidaw_init(
    sample_rate: f32,
    ring_buffer_ptr: *mut u8,
    ring_buffer_len: u32,
) -> i32 {
    if ring_buffer_ptr.is_null()
        || (ring_buffer_len as usize) < SHM_BYTES
        || !(ring_buffer_ptr as usize).is_multiple_of(SHM_ALIGN)
    {
        return OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED;
    }

    // SAFETY: we just checked non-null, length >= SHM_BYTES, and
    // SHM_ALIGN-alignment above, which is exactly `ShmView::new`'s
    // documented precondition. The pointer stays valid for as long as
    // the caller keeps the wasm memory alive, which for the control
    // block (this module's own static, not something the host can free
    // out from under us) is the module's entire lifetime.
    let view = unsafe { ShmView::new(ring_buffer_ptr) };
    view.init(sample_rate as u32);

    // SAFETY: `oxidaw_init` is documented to run once, before any
    // concurrent `oxidaw_process` call (ADR-0001 step 3) — there is no
    // other writer of `ENGINE` at this point, so this raw write is
    // exclusive in practice even though `EngineCell` offers no
    // compile-time proof of that.
    unsafe {
        // `write` doesn't drop the old contents: a second `oxidaw_init`
        // (a contract violation) leaks the first engine rather than
        // dropping uninitialized memory.
        (*ENGINE.0.get()).write(Engine::new(sample_rate));
    }

    // `Release`: publishes both the `ShmView::init` writes above (plain
    // stores, already ordered by program order on this thread) and the
    // `ENGINE` write, to whatever `oxidaw_process` call later observes
    // `READY == true` with `Acquire`.
    READY.store(true, Ordering::Release);

    OXIDAW_OK
}

// ---------------------------------------------------------------------
// §10.5/§10.6 — oxidaw_process
// ---------------------------------------------------------------------

/// Renders one block of audio.
///
/// `ptr_in` must be the value returned by [`oxidaw_audio_in_ptr`], holding
/// `num_frames` interleaved stereo input frames (zeros when there's no
/// input), or null for no input; `ptr_out` must be the
/// value returned by [`oxidaw_audio_out_ptr`]. `num_frames` is clamped to
/// [`MAX_FRAMES_PER_BLOCK`] defensively; Web Audio always calls with
/// exactly `128`.
///
/// Outputs silence (leaves `ptr_out` untouched — the host is expected to
/// have zeroed or not yet read it) if [`oxidaw_init`] has not completed
/// successfully, rather than panicking or reading uninitialized engine
/// state; this mirrors the host-side "output silence until ready" gate
/// ADR-0001 step 3 describes, as defense in depth.
///
/// # Safety
/// `ptr_in` (unless null) and `ptr_out` must be valid for
/// `num_frames.min(MAX_FRAMES_PER_BLOCK) * NUM_CHANNELS` reads and writes
/// of `f32` respectively; passing anything other than
/// `oxidaw_audio_out_ptr()`'s own return value violates that. See
/// [`oxidaw_init`]'s docs for why this is `unsafe` despite also being a
/// `#[no_mangle] extern "C"` export.
#[no_mangle]
pub unsafe extern "C" fn oxidaw_process(ptr_in: *const f32, ptr_out: *mut f32, num_frames: u32) {
    // `Acquire`: pairs with `oxidaw_init`'s `Release` store — if we
    // observe `true` here, every write `oxidaw_init` made to `ENGINE`
    // and the control block is guaranteed visible to us before we touch
    // either below.
    if !READY.load(Ordering::Acquire) {
        return;
    }
    if ptr_out.is_null() {
        return; // Defensive: never dereference a null output pointer.
    }

    let num_frames = num_frames.min(MAX_FRAMES_PER_BLOCK);
    let len = num_frames as usize * oxidaw_engine::engine::NUM_CHANNELS;

    // SAFETY: the caller contract documented on this function requires
    // `ptr_out` to be `oxidaw_audio_out_ptr()`'s return value, which is
    // valid for `AUDIO_BUFFER_LEN` (`MAX_FRAMES_PER_BLOCK * NUM_CHANNELS`)
    // `f32`s; `len <= AUDIO_BUFFER_LEN` follows from the `.min()` clamp
    // above, so this slice never reads/writes past that allocation even
    // if the caller's `num_frames` argument was too large.
    let out: &mut [f32] = unsafe { core::slice::from_raw_parts_mut(ptr_out, len) };
    let input: &[f32] = if ptr_in.is_null() {
        &[]
    } else {
        // SAFETY: as for `out`, with `ptr_in` from `oxidaw_audio_in_ptr()`;
        // JS writes it only between calls, never during one.
        unsafe { core::slice::from_raw_parts(ptr_in, len) }
    };

    // SAFETY: `READY == true` (checked above with `Acquire`) is exactly
    // the happens-before-established guarantee that `ENGINE` has been
    // written and it is safe to form a unique `&mut Engine` here — no
    // other code ever takes `&mut` through this cell concurrently
    // (single audio thread, one call to `oxidaw_process` completes
    // before the next begins, per ADR-0001's synchronous `process()`
    // model).
    let engine = unsafe { (*ENGINE.0.get()).assume_init_mut() };

    // SAFETY: `CONTROL_BLOCK` is `SHM_BYTES`-sized and `SHM_ALIGN`-aligned
    // by construction (`#[repr(align(64))]` above), so this always
    // satisfies `ShmView::new`'s precondition — unlike `oxidaw_init`'s
    // view (built from a host-supplied pointer we must validate), this
    // one is always valid and needs no runtime check.
    let view = unsafe { ShmView::new(CONTROL_BLOCK.0.get().cast::<u8>()) };

    engine.process_block_with_input(view, sample_memory(), input, out, num_frames);
}

/// The clip PCM lives in this module's own linear memory, in pages the main
/// thread appends with `memory.grow` (ADR-0009), so the sample memory is
/// simply "all of linear memory": base address 0, current size. The size
/// is re-read every block because the main thread grows it between blocks.
#[cfg(target_arch = "wasm32")]
fn sample_memory() -> SampleMemory<'static> {
    let len = core::arch::wasm32::memory_size(0) * 65_536;
    // SAFETY: every address below `memory.size` is readable wasm memory,
    // and the main thread only writes a buffer before publishing it.
    unsafe { SampleMemory::from_raw(0, len) }
}

/// Native builds (this crate's own tests) have no linear memory to play.
#[cfg(not(target_arch = "wasm32"))]
fn sample_memory() -> SampleMemory<'static> {
    SampleMemory::EMPTY
}

// `oxidaw_push_command` is deliberately NOT exported — see
// `docs/dsp/wasm-abi.md`'s "Deviations" section: §10.5 fully specifies
// the producer side as direct JS `Atomics` operations on the control
// block, with no WASM call in the loop at all. `test_push_command` below
// is a test-only stand-in that calls the same `ShmView::push_command`
// the (nonexistent) export would have wrapped, so this crate's own tests
// can drive the ring the same way the real UI thread will.
#[cfg(test)]
fn test_push_command(view: ShmView, tag: u32, target_id: u32, value: f32, sample_offset: u32) {
    use oxidaw_engine::shm::Command;
    view.push_command(Command {
        tag,
        target_id,
        value,
        sample_offset,
    })
    .expect("test ring should never be full");
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxidaw_engine::shm::{
        CMD_NOOP, CMD_SET_FREQUENCY, CMD_SET_GAIN, CMD_TRANSPORT_PLAY, CMD_TRANSPORT_STOP,
    };

    // All tests below share the crate's process-wide `static` state
    // (`CONTROL_BLOCK`/`ENGINE`/`READY`/audio buffers) — there is exactly
    // one "wasm instance" per test binary, mirroring the real
    // single-instance-per-worklet deployment model this crate targets.
    // Running them concurrently (cargo's default) would race on those
    // statics, so this is deliberately *one* test function doing
    // everything in sequence rather than several independent `#[test]`s.
    #[test]
    fn full_lifecycle_init_process_and_command_dispatch() {
        // SAFETY: this whole test plays the role of the trusted JS host —
        // every `oxidaw_init`/`oxidaw_process` call below passes exactly
        // the pointers those functions' own docs require (values
        // obtained from `oxidaw_shm_ptr`/`oxidaw_audio_out_ptr`, or
        // deliberately-invalid ones in the two cases below that are
        // testing the defensive null/too-small paths, which are
        // documented to be handled safely rather than dereferenced).
        unsafe {
            let shm_ptr = oxidaw_shm_ptr();
            let shm_len = oxidaw_shm_len();
            assert_eq!(shm_len as usize, SHM_BYTES);
            assert!(!shm_ptr.is_null());
            assert_eq!(
                (shm_ptr as usize) % SHM_ALIGN,
                0,
                "static control block must be 64-byte aligned"
            );

            // Too-small length is rejected without touching engine state.
            assert_eq!(
                oxidaw_init(48_000.0, shm_ptr, 4),
                OXIDAW_ERR_TOO_SMALL_OR_MISALIGNED
            );
            assert!(!READY.load(Ordering::Acquire));

            // Real init succeeds.
            assert_eq!(oxidaw_init(48_000.0, shm_ptr, shm_len), OXIDAW_OK);
            assert!(READY.load(Ordering::Acquire));

            let out_ptr = oxidaw_audio_out_ptr();
            assert!(!out_ptr.is_null());

            // The engine starts stopped, so the first block is silent...
            oxidaw_process(core::ptr::null(), out_ptr, MAX_FRAMES_PER_BLOCK);
            let out = core::slice::from_raw_parts(out_ptr, AUDIO_BUFFER_LEN);
            assert!(
                out.iter().all(|&s| s == 0.0),
                "expected silence before play"
            );

            // ...and after a transport-play command through the real ring,
            // the defaults (440Hz/0.2 gain) produce non-silent output.
            // SAFETY: same static control block oxidaw_init already validated.
            let view = ShmView::new(shm_ptr);
            test_push_command(view, CMD_TRANSPORT_PLAY, 0, 0.0, 0);
            for _ in 0..8 {
                oxidaw_process(core::ptr::null(), out_ptr, MAX_FRAMES_PER_BLOCK);
            }
            // SAFETY: test-only read of our own static buffer, single-threaded.
            let out = core::slice::from_raw_parts(out_ptr, AUDIO_BUFFER_LEN);
            assert!(
                out.iter().any(|&s| s != 0.0),
                "expected non-silent output after several blocks"
            );

            // Command dispatch: push a CMD_SET_GAIN=0 through the real ring
            // (not a direct Engine call) to prove oxidaw_process actually
            // drains commands from the control block it was handed.
            test_push_command(view, CMD_SET_GAIN, 0, 0.0, 0);
            for _ in 0..300 {
                oxidaw_process(core::ptr::null(), out_ptr, MAX_FRAMES_PER_BLOCK);
            }
            let out = core::slice::from_raw_parts(out_ptr, AUDIO_BUFFER_LEN);
            assert!(
                out.iter().all(|&s| s.abs() < 1e-3),
                "gain=0 should have silenced the output by now"
            );

            // Telemetry is reachable and reports PLAYING once a
            // transport-play command round-trips through the same path.
            test_push_command(view, CMD_TRANSPORT_PLAY, 0, 0.0, 0);
            oxidaw_process(core::ptr::null(), out_ptr, MAX_FRAMES_PER_BLOCK);
            let t = view.read_telemetry().expect("untorn telemetry read");
            assert_eq!(t.status_flags & shm::PLAYING, shm::PLAYING);

            test_push_command(view, CMD_TRANSPORT_STOP, 0, 0.0, 0);
            oxidaw_process(core::ptr::null(), out_ptr, MAX_FRAMES_PER_BLOCK);
            let t = view.read_telemetry().expect("untorn telemetry read");
            assert_eq!(t.status_flags & shm::PLAYING, 0);

            // Unrecognized/no-op tags don't panic or desync the ring.
            test_push_command(view, CMD_NOOP, 0, 0.0, 0);
            test_push_command(view, CMD_SET_FREQUENCY, 0, 880.0, 0);
            oxidaw_process(core::ptr::null(), out_ptr, MAX_FRAMES_PER_BLOCK);

            // num_frames larger than MAX_FRAMES_PER_BLOCK is clamped, not UB.
            oxidaw_process(core::ptr::null(), out_ptr, u32::MAX);

            // A null output pointer is ignored, not dereferenced.
            oxidaw_process(
                core::ptr::null(),
                core::ptr::null_mut(),
                MAX_FRAMES_PER_BLOCK,
            );

            // The input buffer reaches the engine: its peak shows up in
            // the input meter.
            let in_ptr = oxidaw_audio_in_ptr();
            assert!(!in_ptr.is_null());
            let input = core::slice::from_raw_parts_mut(in_ptr, AUDIO_BUFFER_LEN);
            input.fill(0.0);
            input[10] = 0.75;
            oxidaw_process(in_ptr, out_ptr, MAX_FRAMES_PER_BLOCK);
            assert_eq!(view.read_meter(shm::INPUT_METER_INDEX), [0.75, 0.0]);
        }
    }
}

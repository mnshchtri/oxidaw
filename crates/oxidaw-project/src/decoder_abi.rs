//! Raw `extern "C"` surface of the decode Worker's wasm module
//! (`docs/adr/0009-audio-tracks.md`), built only for wasm32:
//!
//! ```text
//! cargo rustc -p oxidaw-project --lib --crate-type cdylib \
//!     --target wasm32-unknown-unknown --profile wasm-release
//! ```
//!
//! (with `RUSTFLAGS` overriding `.cargo/config.toml`'s shared-memory
//! flags — see `web/scripts/build-wasm-decoder.mjs`).
//!
//! Same style as the engine's ABI (ADR-0001): plain numbers and pointers
//! into this module's own memory, no generated JS glue. The Worker:
//!
//! 1. `oxd_alloc(len)` → copies the file bytes in (and the extension the
//!    same way);
//! 2. `oxd_decode(...)` → `0` on success, `-1` on failure;
//! 3. reads the result through the `oxd_result_*` getters (or the error
//!    message through `oxd_error_*`), copying the arrays out;
//! 4. `oxd_clear()` to free the result before the next file.
//!
//! The module is single-threaded (a Worker owns it), so the result lives in
//! a `thread_local!` — per-thread global state without `static mut`.

use std::cell::RefCell;

use crate::audio::{decode, peaks, DecodedAudio};

#[derive(Default)]
struct DecodeState {
    audio: Option<DecodedAudio>,
    peaks: Vec<f32>,
    error: String,
}

thread_local! {
    static STATE: RefCell<DecodeState> = RefCell::new(DecodeState::default());
}

/// Allocates `len` bytes for the caller to fill; ownership passes back to
/// this module through [`oxd_decode`] (input) or [`oxd_free`].
#[no_mangle]
pub extern "C" fn oxd_alloc(len: usize) -> *mut u8 {
    // A `Vec` whose length is its capacity, "leaked" to the caller:
    // `ManuallyDrop` stops Rust freeing it when this function returns.
    let mut buffer = std::mem::ManuallyDrop::new(vec![0u8; len]);
    buffer.as_mut_ptr()
}

/// Frees a buffer from [`oxd_alloc`] that wasn't passed to [`oxd_decode`].
///
/// # Safety
/// `ptr`/`len` must come from one `oxd_alloc(len)` call, freed once.
#[no_mangle]
pub unsafe extern "C" fn oxd_free(ptr: *mut u8, len: usize) {
    // SAFETY: rebuilds exactly the Vec `oxd_alloc` leaked (length ==
    // capacity == len), which is then dropped normally.
    drop(unsafe { Vec::from_raw_parts(ptr, len, len) });
}

/// Decodes the file in `file_ptr..file_ptr + file_len` to `target_rate`,
/// taking ownership of (and freeing) both input buffers. `ext_ptr` may be
/// null for "no extension hint".
///
/// # Safety
/// `file_ptr`/`file_len` and, if non-null, `ext_ptr`/`ext_len` must each
/// come from one `oxd_alloc` call and not be used again afterwards.
#[no_mangle]
pub unsafe extern "C" fn oxd_decode(
    file_ptr: *mut u8,
    file_len: usize,
    ext_ptr: *mut u8,
    ext_len: usize,
    target_rate: u32,
) -> i32 {
    // SAFETY: both buffers came from `oxd_alloc` per this function's contract.
    let bytes = unsafe { Vec::from_raw_parts(file_ptr, file_len, file_len) };
    let extension = if ext_ptr.is_null() {
        None
    } else {
        let ext = unsafe { Vec::from_raw_parts(ext_ptr, ext_len, ext_len) };
        String::from_utf8(ext).ok()
    };

    let result = decode(bytes, extension.as_deref(), target_rate);
    STATE.with_borrow_mut(|state| {
        *state = DecodeState::default();
        match result {
            Ok(audio) => {
                state.peaks = peaks(&audio.samples, usize::from(audio.channels));
                state.audio = Some(audio);
                0
            }
            Err(error) => {
                state.error = error.to_string();
                -1
            }
        }
    })
}

/// Reads one number out of the current result (0 when there is none).
fn with_audio(read: impl FnOnce(&DecodedAudio) -> usize) -> usize {
    STATE.with_borrow(|state| state.audio.as_ref().map_or(0, read))
}

/// Address of the interleaved `f32` samples.
#[no_mangle]
pub extern "C" fn oxd_result_samples_ptr() -> usize {
    with_audio(|audio| audio.samples.as_ptr() as usize)
}

/// Frames in the result (samples per channel), at the target rate.
#[no_mangle]
pub extern "C" fn oxd_result_frames() -> usize {
    with_audio(|audio| audio.frames)
}

/// Channels in the result: 1 or 2.
#[no_mangle]
pub extern "C" fn oxd_result_channels() -> usize {
    with_audio(|audio| usize::from(audio.channels))
}

/// The file's own sample rate, before resampling.
#[no_mangle]
pub extern "C" fn oxd_result_source_rate() -> usize {
    with_audio(|audio| audio.source_sample_rate as usize)
}

/// Address of the `[min, max, …]` waveform peaks.
#[no_mangle]
pub extern "C" fn oxd_result_peaks_ptr() -> usize {
    STATE.with_borrow(|state| state.peaks.as_ptr() as usize)
}

/// Number of `f32`s in the peaks array (two per peak block).
#[no_mangle]
pub extern "C" fn oxd_result_peaks_len() -> usize {
    STATE.with_borrow(|state| state.peaks.len())
}

/// Address of the last error's UTF-8 message.
#[no_mangle]
pub extern "C" fn oxd_error_ptr() -> usize {
    STATE.with_borrow(|state| state.error.as_ptr() as usize)
}

/// Length in bytes of the last error's message.
#[no_mangle]
pub extern "C" fn oxd_error_len() -> usize {
    STATE.with_borrow(|state| state.error.len())
}

/// Frees the current result.
#[no_mangle]
pub extern "C" fn oxd_clear() {
    STATE.with_borrow_mut(|state| *state = DecodeState::default());
}

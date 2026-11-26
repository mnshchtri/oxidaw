//! Pure DSP primitives: filters, oscillators, envelopes, effects.
//!
//! Design constraints (see `docs/ARCHITECTURE.md` §1 and the workspace-wide
//! real-time-safety rule): every `process`-style function in this crate must
//! be allocation-free, lock-free, and panic-free. This crate is also
//! `no_std` (except when compiling its own unit tests — see the
//! `cfg_attr` below): it has no business needing an allocator or OS
//! facilities, and more importantly it must compile as part of
//! `oxidaw-wasm`'s realtime, shared-memory `wasm32-unknown-unknown` build,
//! which cannot link the standard prebuilt `std`/`core` (see
//! `docs/dsp/wasm-abi.md` for why — short version: that build needs a
//! `core` recompiled with wasm atomics support via `-Z build-std`, and a
//! `no_std` crate graph is what makes that tractable without pulling in all
//! of `std`). "One engine, two targets" (§1.1) still holds: this same
//! `no_std` source compiles unmodified for native (`oxidaw-render`) too —
//! native targets link a `core`/`alloc` built with full atomics support by
//! default, so nothing wasm-specific leaks in here.
//!
//! `core` doesn't provide transcendental float functions (`sin`, etc. — those
//! live in `std`, gated behind an OS-provided libm on most platforms), so we
//! pull in the `libm` crate instead: pure-Rust, `no_std`, no heap allocation,
//! no panics.

#![cfg_attr(not(test), no_std)]
#![warn(missing_docs)]

pub mod biquad;
pub mod delay_line;
pub mod denormal;
pub mod effect;
pub mod effects;
pub mod envelope;
pub mod fade;
pub mod fdn;
pub mod lfo;
pub mod osc;
pub mod oversample;
pub mod smoothing;
pub mod synth;

/// Placeholder to be replaced by real DSP primitives starting at M2/M3.
///
/// Exists only so this crate compiles as a non-empty library during the M0
/// skeleton milestone.
pub fn crate_name() -> &'static str {
    "oxidaw-dsp"
}

// Unit tests need `std` (the test harness itself requires it), which is
// exactly what `#![cfg_attr(not(test), no_std)]` above grants back when
// `cfg(test)` is set — `cargo test -p oxidaw-dsp` runs natively with `std`
// available, while every other build of this crate (including the one that
// ends up in the wasm32 AudioWorklet binary) is `no_std`.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_its_own_name() {
        assert_eq!(crate_name(), "oxidaw-dsp");
    }
}

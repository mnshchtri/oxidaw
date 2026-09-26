//! Audio graph, tracks, buses, mixer, transport, sample-accurate scheduling.
//! The engine works in frames: the tempo map lives in `oxidaw-project`, and
//! clip positions are resolved to frames before they get here (ADR-0010).
//!
//! Compiles to both `wasm32-unknown-unknown` (inside the AudioWorklet, see
//! `oxidaw-wasm` and `docs/adr/0001-audio-runtime-wasm-audioworklet.md`) and
//! native (inside `oxidaw-render`, for offline export). The same code must
//! produce the same audio on both targets — see the M6 parity test in
//! `docs/MILESTONES.md`.
//!
//! This crate owns *render state*; `oxidaw-project` owns the *project model*
//! that the main thread edits. See `docs/ARCHITECTURE.md` §1 for the
//! ownership split.
//!
//! `no_std` outside of its own unit tests, for the same reason as
//! `oxidaw-dsp` (see that crate's `lib.rs` doc) — this crate is compiled
//! directly into `oxidaw-wasm`'s realtime cdylib.

#![cfg_attr(not(test), no_std)]
#![warn(missing_docs)]

pub mod effects;
pub mod engine;
pub mod metronome;
pub mod shm;

pub use engine::Engine;

/// Placeholder to be replaced by the real engine (transport, mixer, graph)
/// starting at M2. Exists only so this crate compiles as a non-empty
/// library during the M0 skeleton milestone.
pub fn crate_name() -> &'static str {
    "oxidaw-engine"
}

/// Confirms the `oxidaw-dsp` dependency link compiles and links correctly.
#[cfg(test)]
fn dsp_dependency_name() -> &'static str {
    oxidaw_dsp::crate_name()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_its_own_name() {
        assert_eq!(crate_name(), "oxidaw-engine");
    }

    #[test]
    fn depends_on_oxidaw_dsp() {
        assert_eq!(dsp_dependency_name(), "oxidaw-dsp");
    }
}

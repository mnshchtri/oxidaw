//! WASM bindings for the browser.
//!
//! This crate will eventually contain two distinct API surfaces (see
//! `docs/adr/0001-audio-runtime-wasm-audioworklet.md`):
//!
//! 1. A **realtime surface** — raw `#[no_mangle] extern "C"` functions only,
//!    no `wasm-bindgen`, built for `wasm32-unknown-unknown` with shared
//!    memory (`+atomics,+bulk-memory`) and loaded inside the
//!    `AudioWorkletProcessor`. Starts at M1.
//! 2. A **non-realtime surface** — free to use `wasm-bindgen` normally,
//!    loaded in a plain Web Worker for audio decoding (`symphonia`, see
//!    ADR-0005) and waveform peak generation. Starts at M2.
//!
//! Neither surface exists yet; this is the M0 skeleton stub.

#![warn(missing_docs)]

/// Placeholder to be replaced by the realtime + non-realtime WASM surfaces
/// starting at M1/M2. Exists only so this crate compiles as a non-empty
/// library during the M0 skeleton milestone.
pub fn crate_name() -> &'static str {
    "oxidaw-wasm"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_its_own_name() {
        assert_eq!(crate_name(), "oxidaw-wasm");
    }

    #[test]
    fn depends_on_engine_and_project() {
        assert_eq!(oxidaw_engine::crate_name(), "oxidaw-engine");
        assert_eq!(oxidaw_project::crate_name(), "oxidaw-project");
    }
}

//! Pure DSP primitives: filters, oscillators, envelopes, effects.
//!
//! Design constraints (see `docs/ARCHITECTURE.md` and the workspace-wide
//! real-time-safety rule): every `process`-style function in this crate must
//! be allocation-free, lock-free, and panic-free once M1+ lands real DSP code.
//! `no_std` compatibility is a target for this crate specifically (it has no
//! business needing an allocator or OS facilities) but is not yet enforced —
//! that's a concrete task for the first real DSP primitive, not the M0 stub.

#![warn(missing_docs)]

/// Placeholder to be replaced by real DSP primitives starting at M2/M3.
///
/// Exists only so this crate compiles as a non-empty library during the M0
/// skeleton milestone.
pub fn crate_name() -> &'static str {
    "oxidaw-dsp"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_its_own_name() {
        assert_eq!(crate_name(), "oxidaw-dsp");
    }
}

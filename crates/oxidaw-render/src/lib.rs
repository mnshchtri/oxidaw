//! Native offline renderer: takes an `oxidaw-project` project + its source
//! audio and produces WAV/FLAC output using the *same* `oxidaw-engine` code
//! that runs in the browser's AudioWorklet.
//!
//! This is the native half of the "one engine, two targets" principle
//! (`docs/ARCHITECTURE.md` §1) and is what the M6 parity test renders against
//! to confirm browser and native output agree.

#![warn(missing_docs)]

/// Placeholder to be replaced by the real offline renderer starting at M6.
/// Exists only so this crate compiles as a non-empty library during the M0
/// skeleton milestone.
pub fn crate_name() -> &'static str {
    "oxidaw-render"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_its_own_name() {
        assert_eq!(crate_name(), "oxidaw-render");
    }

    #[test]
    fn depends_on_engine_and_project() {
        assert_eq!(oxidaw_engine::crate_name(), "oxidaw-engine");
        assert_eq!(oxidaw_project::crate_name(), "oxidaw-project");
    }
}

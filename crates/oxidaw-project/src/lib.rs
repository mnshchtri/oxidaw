//! Serde-serializable project model (tracks, clips, regions, automation,
//! presets), versioned schema + migrations, and the undo/redo command stack.
//!
//! Owned by the main thread — see `docs/ARCHITECTURE.md` §1 and
//! `docs/adr/0007-project-model-undo-crdt-readiness.md` for the design
//! constraints this crate must follow once real types land (stable UUIDs on
//! every addressable entity, granular field-level commands, no CRDT
//! dependency yet).

#![warn(missing_docs)]

/// Placeholder to be replaced by the real project model + undo stack
/// starting at M2/M4. Exists only so this crate compiles as a non-empty
/// library during the M0 skeleton milestone.
pub fn crate_name() -> &'static str {
    "oxidaw-project"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_its_own_name() {
        assert_eq!(crate_name(), "oxidaw-project");
    }
}

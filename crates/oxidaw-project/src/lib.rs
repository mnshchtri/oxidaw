//! Versioned project document format (schema v1): the JSON a project is
//! saved as, in the browser today (IndexedDB) and on the server from M5.
//!
//! Per `docs/adr/0008-project-sessions-local-persistence.md`, the *live*
//! editing model and undo stack live in TypeScript on the main thread
//! (`web/src/lib/project/`). This crate owns the *document format*: the
//! serde types, validation, and migrations, so that native code
//! (`oxidaw-render` at M6, `oxidaw-server` at M5) reads exactly what the
//! browser writes. `tests/fixtures/project-v1.json` is the golden document
//! both sides test against.
//!
//! ADR-0007's CRDT-readiness rules still apply: every addressable entity
//! carries a stable UUID, and nothing is addressed by array position.

#![warn(missing_docs)]

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// The schema version this crate writes, and the newest it can read.
pub const SCHEMA_VERSION: u32 = 1;

/// Inclusive tempo range accepted by validation, in beats per minute.
pub const TEMPO_RANGE_BPM: (f64, f64) = (20.0, 999.0);

/// Inclusive track volume range, in dB. The bottom of the range is treated
/// as silence (−∞ dB) by the engine rather than as literally −60 dB.
pub const VOLUME_RANGE_DB: (f32, f32) = (-60.0, 6.0);

/// Maximum project/track name length, in characters (not bytes).
pub const MAX_NAME_CHARS: usize = 100;

/// A whole project: one session's worth of tracks plus its musical settings.
//
// `rename_all = "camelCase"` makes the JSON keys match TypeScript
// conventions (`schemaVersion`, `tempoBpm`, …) while the Rust fields stay
// snake_case — serde renames at (de)serialization time, no runtime cost.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    /// Document schema version; see [`SCHEMA_VERSION`] and [`load`].
    pub schema_version: u32,
    /// Stable project identity.
    pub id: Uuid,
    /// User-visible project name.
    pub name: String,
    /// Creation time, Unix epoch milliseconds.
    pub created_at_ms: u64,
    /// Last modification time, Unix epoch milliseconds.
    pub updated_at_ms: u64,
    /// Project tempo in beats per minute (single tempo; a tempo map is M2).
    pub tempo_bpm: f64,
    /// Project time signature.
    pub time_signature: TimeSignature,
    /// Session sample rate the project was created at, in Hz.
    pub sample_rate: u32,
    /// Tracks in display order (top to bottom). Order is meaningful for
    /// display only; tracks are addressed by [`Track::id`], never by index.
    pub tracks: Vec<Track>,
}

/// A musical time signature, e.g. 4/4 or 6/8.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeSignature {
    /// Beats per bar.
    pub numerator: u8,
    /// Note value of one beat; must be a power of two.
    pub denominator: u8,
}

/// One track in the session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    /// Stable track identity.
    pub id: Uuid,
    /// User-visible track name.
    pub name: String,
    /// What kind of input this track holds.
    pub kind: TrackKind,
    /// Display color, `#rrggbb`.
    pub color: String,
    /// Channel volume in dB, within [`VOLUME_RANGE_DB`].
    pub volume_db: f32,
    /// Constant-power pan position, −1 (left) to +1 (right).
    pub pan: f32,
    /// Channel mute.
    pub muted: bool,
    /// Channel solo.
    pub soloed: bool,
}

/// What a track records/plays. Serialized as a camelCase string
/// (`"audio"`, `"instrument"`, `"drumMachine"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TrackKind {
    /// Recorded or imported audio (voice, guitar, samples).
    Audio,
    /// A virtual instrument played from MIDI (keyboard, controller, piano roll).
    Instrument,
    /// A step-sequenced drum machine.
    DrumMachine,
}

/// Why a document couldn't be loaded.
#[derive(Debug, thiserror::Error)]
pub enum ProjectError {
    /// Not JSON, or JSON that doesn't match the schema's shape.
    #[error("malformed project document: {0}")]
    Malformed(#[from] serde_json::Error),
    /// Written by a newer Oxidaw than this one.
    #[error("project schema version {found} is newer than the supported version {SCHEMA_VERSION}")]
    UnsupportedVersion {
        /// The version found in the document.
        found: u64,
    },
    /// Well-formed, but a value is out of range or inconsistent.
    #[error("invalid project: {0}")]
    Invalid(String),
}

/// Parses, migrates (to [`SCHEMA_VERSION`]) and validates a project document.
pub fn load(json: &str) -> Result<Project, ProjectError> {
    // Peek at the version before committing to a concrete struct shape, so
    // an older document can be migrated as untyped JSON first.
    let value: serde_json::Value = serde_json::from_str(json)?;
    let version = value
        .get("schemaVersion")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| ProjectError::Invalid("missing schemaVersion".into()))?;
    if version > u64::from(SCHEMA_VERSION) {
        return Err(ProjectError::UnsupportedVersion { found: version });
    }
    // v1 is the first version, so there is nothing to migrate from yet.
    // Future versions add `migrate_v1_to_v2(value) -> Value` steps here.
    let project: Project = serde_json::from_value(value)?;
    project.validate()?;
    Ok(project)
}

impl Project {
    /// Checks every range/consistency rule the type system can't express.
    pub fn validate(&self) -> Result<(), ProjectError> {
        let invalid = |msg: String| Err(ProjectError::Invalid(msg));

        if self.schema_version != SCHEMA_VERSION {
            return invalid(format!("schemaVersion must be {SCHEMA_VERSION}"));
        }
        validate_name("project name", &self.name)?;
        let (lo, hi) = TEMPO_RANGE_BPM;
        if !(lo..=hi).contains(&self.tempo_bpm) {
            return invalid(format!("tempo {} outside {lo}..={hi} BPM", self.tempo_bpm));
        }
        let ts = self.time_signature;
        if !(1..=32).contains(&ts.numerator) {
            return invalid(format!(
                "time signature numerator {} outside 1..=32",
                ts.numerator
            ));
        }
        if !(ts.denominator.is_power_of_two() && ts.denominator <= 32) {
            return invalid(format!(
                "time signature denominator {} is not one of 1, 2, 4, 8, 16, 32",
                ts.denominator
            ));
        }
        if !(8_000..=384_000).contains(&self.sample_rate) {
            return invalid(format!(
                "sample rate {} outside 8000..=384000 Hz",
                self.sample_rate
            ));
        }
        if self.updated_at_ms < self.created_at_ms {
            return invalid("updatedAtMs is earlier than createdAtMs".into());
        }

        let mut seen = std::collections::HashSet::with_capacity(self.tracks.len());
        for track in &self.tracks {
            // `HashSet::insert` returns false when the value was already
            // present, which is exactly the duplicate check we need.
            if !seen.insert(track.id) {
                return invalid(format!("duplicate track id {}", track.id));
            }
            track.validate()?;
        }
        Ok(())
    }
}

impl Track {
    fn validate(&self) -> Result<(), ProjectError> {
        let invalid = |msg: String| Err(ProjectError::Invalid(msg));

        validate_name("track name", &self.name)?;
        if !is_hex_color(&self.color) {
            return invalid(format!(
                "track {} color {:?} is not #rrggbb",
                self.id, self.color
            ));
        }
        let (lo, hi) = VOLUME_RANGE_DB;
        // `contains` on a float range is false for NaN, so this also rejects NaN.
        if !(lo..=hi).contains(&self.volume_db) {
            return invalid(format!(
                "track {} volume {} dB outside {lo}..={hi}",
                self.id, self.volume_db
            ));
        }
        if !(-1.0..=1.0).contains(&self.pan) {
            return invalid(format!("track {} pan {} outside -1..=1", self.id, self.pan));
        }
        Ok(())
    }
}

fn validate_name(what: &str, name: &str) -> Result<(), ProjectError> {
    if name.trim().is_empty() {
        return Err(ProjectError::Invalid(format!("{what} is empty")));
    }
    // `chars().count()` counts Unicode scalar values; `len()` would count
    // UTF-8 bytes and reject a 40-character name written in, say, Hindi.
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(ProjectError::Invalid(format!(
            "{what} is longer than {MAX_NAME_CHARS} characters"
        )));
    }
    Ok(())
}

fn is_hex_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../tests/fixtures/project-v1.json");

    fn fixture() -> Project {
        load(FIXTURE).expect("golden fixture loads")
    }

    #[test]
    fn golden_fixture_loads_and_round_trips() {
        let project = fixture();
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert_eq!(project.tracks.len(), 3);
        assert_eq!(project.tracks[2].kind, TrackKind::DrumMachine);

        let reserialized = serde_json::to_string(&project).unwrap();
        assert_eq!(load(&reserialized).unwrap(), project);
    }

    #[test]
    fn track_kind_uses_camel_case_strings() {
        assert_eq!(
            serde_json::to_string(&TrackKind::DrumMachine).unwrap(),
            "\"drumMachine\""
        );
    }

    #[test]
    fn rejects_newer_schema_version() {
        let json = FIXTURE.replacen("\"schemaVersion\": 1", "\"schemaVersion\": 2", 1);
        assert!(matches!(
            load(&json),
            Err(ProjectError::UnsupportedVersion { found: 2 })
        ));
    }

    #[test]
    fn rejects_missing_schema_version() {
        assert!(matches!(load("{}"), Err(ProjectError::Invalid(_))));
    }

    #[test]
    fn rejects_malformed_json() {
        assert!(matches!(load("not json"), Err(ProjectError::Malformed(_))));
    }

    #[test]
    fn rejects_duplicate_track_ids() {
        let mut project = fixture();
        project.tracks[1].id = project.tracks[0].id;
        assert!(project.validate().is_err());
    }

    #[test]
    fn rejects_out_of_range_values() {
        // An array of plain function pointers: closures that capture nothing
        // coerce to `fn(&mut Project)`, so they can share one array type.
        let cases: [fn(&mut Project); 8] = [
            |p| p.tempo_bpm = 10.0,
            |p| p.time_signature.denominator = 3,
            |p| p.time_signature.numerator = 0,
            |p| p.name = "   ".into(),
            |p| p.tracks[0].volume_db = f32::NAN,
            |p| p.tracks[0].pan = 1.5,
            |p| p.tracks[0].color = "red".into(),
            |p| p.updated_at_ms = p.created_at_ms - 1,
        ];
        for (i, mutate) in cases.iter().enumerate() {
            let mut project = fixture();
            mutate(&mut project);
            assert!(project.validate().is_err(), "case {i} should be rejected");
        }
    }

    #[test]
    fn name_length_counts_characters_not_bytes() {
        let mut project = fixture();
        project.name = "é".repeat(MAX_NAME_CHARS); // 200 bytes, 100 chars
        assert!(project.validate().is_ok());
        project.name.push('é');
        assert!(project.validate().is_err());
    }
}

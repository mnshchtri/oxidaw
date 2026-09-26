//! Effect presets (ADR-0011 §7): a named chain without instance ids.
//! Applying one gives each effect a new id, so the same preset can be used
//! on any number of chains.
//!
//! The four factory presets are committed JSON in `presets/`, validated by
//! the tests here; the web app bundles byte-identical copies from
//! `web/src/lib/effects/presets/` (the web Docker build only sees `web/`),
//! and a test fails if they drift.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::effects::{fill_param_defaults, validate_params, MAX_CHAIN_EFFECTS};
use crate::{validate_name, ProjectError};

/// Current preset format version.
pub const PRESET_SCHEMA_VERSION: u32 = 1;

/// A preset document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    /// Format version; see [`PRESET_SCHEMA_VERSION`].
    pub schema_version: u32,
    /// Shown in the preset menus.
    pub name: String,
    /// The chain, in processing order.
    pub effects: Vec<PresetEffect>,
}

/// One effect of a preset: an [`EffectInstance`](crate::EffectInstance)
/// without its id.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PresetEffect {
    /// Catalog id of the effect type.
    #[serde(rename = "type")]
    pub effect_type: String,
    /// `false` = bypassed.
    pub enabled: bool,
    /// Parameter values by id; missing ones take their default on load.
    pub params: BTreeMap<String, f64>,
}

/// The factory presets' files, in menu order.
const FACTORY: [(&str, &str); 4] = [
    (
        "vocal-warmth.json",
        include_str!("../presets/vocal-warmth.json"),
    ),
    (
        "punchy-drums.json",
        include_str!("../presets/punchy-drums.json"),
    ),
    ("lo-fi.json", include_str!("../presets/lo-fi.json")),
    (
        "big-room-reverb.json",
        include_str!("../presets/big-room-reverb.json"),
    ),
];

/// Parses and validates a preset, filling missing parameters with their
/// defaults.
///
/// Version 1 is the only one so far. A later version is migrated here the
/// way [`load`](crate::load) migrates projects.
pub fn load_preset(json: &str) -> Result<Preset, ProjectError> {
    let mut preset: Preset = serde_json::from_str(json)?;
    if preset.schema_version > PRESET_SCHEMA_VERSION {
        return Err(ProjectError::Invalid(format!(
            "preset schema version {} is newer than the supported version {PRESET_SCHEMA_VERSION}",
            preset.schema_version
        )));
    }
    for effect in &mut preset.effects {
        fill_param_defaults(&effect.effect_type, &mut effect.params);
    }
    preset.validate()?;
    Ok(preset)
}

impl Preset {
    /// Checks the name, the chain's length and every effect against the
    /// catalog.
    pub fn validate(&self) -> Result<(), ProjectError> {
        let invalid = |msg: String| Err(ProjectError::Invalid(msg));
        if self.schema_version != PRESET_SCHEMA_VERSION {
            return invalid(format!(
                "preset schemaVersion must be {PRESET_SCHEMA_VERSION}"
            ));
        }
        validate_name("preset name", &self.name)?;
        if self.effects.is_empty() || self.effects.len() > MAX_CHAIN_EFFECTS {
            return invalid(format!(
                "preset {:?} must have 1 to {MAX_CHAIN_EFFECTS} effects",
                self.name
            ));
        }
        for (index, effect) in self.effects.iter().enumerate() {
            validate_params(
                &format!("preset {:?} effect {}", self.name, index + 1),
                &effect.effect_type,
                &effect.params,
            )?;
        }
        Ok(())
    }
}

/// The factory presets, in menu order.
///
/// # Panics
/// If a committed preset is invalid, which the tests rule out.
#[must_use]
pub fn factory_presets() -> Vec<Preset> {
    FACTORY
        .iter()
        .map(|(file, json)| {
            load_preset(json).unwrap_or_else(|e| panic!("factory preset {file}: {e}"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn factory_presets_are_valid_and_named_as_the_adr_lists_them() {
        let names: Vec<String> = factory_presets().into_iter().map(|p| p.name).collect();
        assert_eq!(
            names,
            ["Vocal Warmth", "Punchy Drums", "Lo-Fi", "Big Room Reverb"]
        );
    }

    #[test]
    fn factory_presets_are_complete_so_loading_changes_nothing() {
        // Every parameter is written out, so what the file says is what
        // the rack shows, whatever the defaults become.
        for (file, json) in FACTORY {
            let raw: Preset = serde_json::from_str(json).unwrap();
            assert_eq!(raw, load_preset(json).unwrap(), "{file}");
        }
    }

    #[test]
    fn the_web_copies_match() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        for (file, json) in FACTORY {
            let path = root.join("../../web/src/lib/effects/presets").join(file);
            if std::env::var_os("UPDATE_PRESETS").is_some() {
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(&path, json).unwrap();
                continue;
            }
            let copy = std::fs::read_to_string(&path).unwrap_or_default();
            assert!(
                copy == json,
                "{} is stale: run `UPDATE_PRESETS=1 cargo test -p oxidaw-project presets`",
                path.display()
            );
        }
    }

    #[test]
    fn missing_params_take_their_defaults() {
        let preset = load_preset(
            r#"{"schemaVersion":1,"name":"Room","effects":[{"type":"reverb","enabled":true,"params":{"mix":40}}]}"#,
        )
        .unwrap();
        let params = &preset.effects[0].params;
        assert_eq!(params["mix"], 40.0);
        assert_eq!(params["decay"], 2000.0);
    }

    #[test]
    fn bad_presets_are_rejected() {
        let effect = r#"{"type":"reverb","enabled":true,"params":{}}"#;
        let doc = |version: u32, name: &str, effects: &str| {
            format!(r#"{{"schemaVersion":{version},"name":"{name}","effects":[{effects}]}}"#)
        };
        let nine = [effect; MAX_CHAIN_EFFECTS + 1].join(",");
        for json in [
            doc(2, "Room", effect),
            doc(1, " ", effect),
            doc(1, &"x".repeat(crate::MAX_NAME_CHARS + 1), effect),
            doc(1, "Room", ""),
            doc(1, "Room", &nine),
            doc(
                1,
                "Room",
                r#"{"type":"flanger9000","enabled":true,"params":{}}"#,
            ),
            doc(
                1,
                "Room",
                r#"{"type":"reverb","enabled":true,"params":{"nope":1}}"#,
            ),
            doc(
                1,
                "Room",
                r#"{"type":"reverb","enabled":true,"params":{"mix":101}}"#,
            ),
            doc(
                1,
                "Room",
                r#"{"type":"delay","enabled":true,"params":{"sync":1.5}}"#,
            ),
        ] {
            assert!(load_preset(&json).is_err(), "{json}");
        }
    }
}

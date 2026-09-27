//! Effect instances in a project (schema v4, ADR-0011 §4) and the catalog
//! they are validated against.
//!
//! The catalog is `effect-catalog.json`, generated from `oxidaw-dsp`'s
//! descriptors by that crate's `tests/catalog.rs`: this crate reads the
//! file rather than depending on the DSP crate, the same way the web app
//! does, so all three agree by construction and CI catches drift.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::ProjectError;

/// Effects per chain (a track's inserts, or the master's).
pub const MAX_CHAIN_EFFECTS: usize = 8;

/// One effect in a chain.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectInstance {
    /// Stable instance identity; the chain's order is the array order.
    pub id: Uuid,
    /// The catalog id of the effect type (`"eq3"`). `type` is a Rust
    /// keyword, so the field is renamed for JSON only.
    #[serde(rename = "type")]
    pub effect_type: String,
    /// `false` = bypassed.
    pub enabled: bool,
    /// Parameter values by parameter id, in each parameter's unit. A
    /// `BTreeMap` rather than a `HashMap` so serialization order is stable.
    pub params: BTreeMap<String, f64>,
}

/// The whole catalog file.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    /// File format version.
    pub format: u32,
    /// Every effect type.
    pub effects: Vec<EffectType>,
}

/// One effect type.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectType {
    /// The engine's type number.
    pub type_id: u32,
    /// Stable id, as stored in [`EffectInstance::effect_type`].
    pub id: String,
    /// Display name.
    pub name: String,
    /// The effect memory each instance needs.
    pub memory: MemorySpec,
    /// Parameters, in engine index order.
    pub params: Vec<ParamType>,
}

/// An effect's memory: `lines` delay lines of `seconds` each.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct MemorySpec {
    /// Number of lines; 0 = no memory.
    pub lines: u32,
    /// Length of each line.
    pub seconds: f64,
}

impl EffectType {
    /// The memory an instance needs at `sample_rate`, in `f32`s. Mirrors
    /// `memoryLength` in the web catalog.
    #[must_use]
    pub fn memory_len(&self, sample_rate: u32) -> usize {
        self.memory.lines as usize * (self.memory.seconds * f64::from(sample_rate)).ceil() as usize
    }
}

/// One parameter of an effect type.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamType {
    /// Stable id, the key in [`EffectInstance::params`].
    pub id: String,
    /// Smallest value.
    pub min: f64,
    /// Largest value.
    pub max: f64,
    /// Value when missing.
    pub default: f64,
    /// `"linear"`, `"log"` or `"choice"`.
    pub scale: String,
}

impl Catalog {
    /// The effect type with `id`.
    #[must_use]
    pub fn get(&self, id: &str) -> Option<&EffectType> {
        self.effects.iter().find(|e| e.id == id)
    }
}

/// The catalog, parsed once on first use. `OnceLock` is the standard
/// library's thread-safe lazy static: the closure runs at most once.
///
/// # Panics
/// If the embedded file doesn't parse, which the tests rule out.
pub fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("../effect-catalog.json"))
            .expect("effect-catalog.json is valid")
    })
}

/// Checks one chain: its length, each effect's type and every parameter.
pub(crate) fn validate_chain(
    owner: &str,
    chain: &[EffectInstance],
    seen: &mut std::collections::HashSet<Uuid>,
) -> Result<(), ProjectError> {
    let invalid = |msg: String| Err(ProjectError::Invalid(msg));
    if chain.len() > MAX_CHAIN_EFFECTS {
        return invalid(format!("{owner} has more than {MAX_CHAIN_EFFECTS} effects"));
    }
    for effect in chain {
        if !seen.insert(effect.id) {
            return invalid(format!("duplicate id {}", effect.id));
        }
        validate_params(
            &format!("effect {}", effect.id),
            &effect.effect_type,
            &effect.params,
        )?;
    }
    Ok(())
}

/// Checks one effect's type and parameters against the catalog; `label`
/// names it in the error (`effect <uuid>`, or a preset's effect).
pub(crate) fn validate_params(
    label: &str,
    effect_type: &str,
    params: &BTreeMap<String, f64>,
) -> Result<(), ProjectError> {
    let invalid = |msg: String| Err(ProjectError::Invalid(msg));
    let Some(kind) = catalog().get(effect_type) else {
        return invalid(format!("{label} has unknown type {effect_type:?}"));
    };
    for (id, &value) in params {
        let Some(param) = kind.params.iter().find(|p| &p.id == id) else {
            return invalid(format!("{label} has unknown parameter {id:?}"));
        };
        // A float range's `contains` is false for NaN.
        if !(param.min..=param.max).contains(&value) {
            return invalid(format!(
                "{label} parameter {id} = {value} outside {}..={}",
                param.min, param.max
            ));
        }
        if param.scale == "choice" && value.fract() != 0.0 {
            return invalid(format!(
                "{label} parameter {id} = {value} is not a whole number"
            ));
        }
    }
    Ok(())
}

/// `params` with every parameter of `effect_type` that it lacks added at
/// its default.
pub(crate) fn fill_param_defaults(effect_type: &str, params: &mut BTreeMap<String, f64>) {
    let Some(kind) = catalog().get(effect_type) else {
        return; // validation reports it
    };
    for param in &kind.params {
        // `entry().or_insert` only inserts when the key is absent.
        params.entry(param.id.clone()).or_insert(param.default);
    }
}

/// Adds every parameter missing from a known effect at its default: how a
/// parameter added to an effect later reaches older projects without a
/// schema bump (ADR-0011 §4).
pub(crate) fn fill_defaults(chain: &mut [EffectInstance]) {
    for effect in chain {
        fill_param_defaults(&effect.effect_type, &mut effect.params);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_parses_and_ids_are_unique() {
        let catalog = catalog();
        assert_eq!(catalog.format, 1);
        let eq = catalog.get("parametric_eq").expect("parametric_eq");
        assert_eq!(eq.params.len(), 16);
        assert!(eq.params[0].scale == "choice");
        for (i, a) in catalog.effects.iter().enumerate() {
            for b in &catalog.effects[i + 1..] {
                assert_ne!(a.id, b.id);
                assert_ne!(a.type_id, b.type_id);
            }
        }
    }

    #[test]
    fn memory_is_lines_times_whole_frames() {
        let catalog = catalog();
        assert_eq!(catalog.get("eq3").unwrap().memory_len(48_000), 0);
        // 0.0015 s × 44 100 = 66.15 → 67 frames per line.
        assert_eq!(catalog.get("limiter").unwrap().memory_len(44_100), 5 * 67);
        assert_eq!(catalog.get("delay").unwrap().memory_len(48_000), 2 * 96_480);
    }
}

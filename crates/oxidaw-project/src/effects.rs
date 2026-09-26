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
    /// Parameters, in engine index order.
    pub params: Vec<ParamType>,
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
        let Some(kind) = catalog().get(&effect.effect_type) else {
            return invalid(format!(
                "effect {} has unknown type {:?}",
                effect.id, effect.effect_type
            ));
        };
        for (id, &value) in &effect.params {
            let Some(param) = kind.params.iter().find(|p| &p.id == id) else {
                return invalid(format!("effect {} has unknown parameter {id:?}", effect.id));
            };
            // A float range's `contains` is false for NaN.
            if !(param.min..=param.max).contains(&value) {
                return invalid(format!(
                    "effect {} parameter {id} = {value} outside {}..={}",
                    effect.id, param.min, param.max
                ));
            }
            if param.scale == "choice" && value.fract() != 0.0 {
                return invalid(format!(
                    "effect {} parameter {id} = {value} is not a whole number",
                    effect.id
                ));
            }
        }
    }
    Ok(())
}

/// Adds every parameter missing from a known effect at its default: how a
/// parameter added to an effect later reaches older projects without a
/// schema bump (ADR-0011 §4).
pub(crate) fn fill_defaults(chain: &mut [EffectInstance]) {
    for effect in chain {
        let Some(kind) = catalog().get(&effect.effect_type) else {
            continue; // validation reports it
        };
        for param in &kind.params {
            // `entry().or_insert` only inserts when the key is absent.
            effect
                .params
                .entry(param.id.clone())
                .or_insert(param.default);
        }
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
}

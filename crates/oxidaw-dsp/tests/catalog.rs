//! Generates `crates/oxidaw-project/effect-catalog.json` from the effect
//! descriptors, and fails if the committed file is stale (ADR-0011
//! option 6C). `oxidaw-project` and the web app read that file; neither
//! depends on this crate. The web app reads an identical copy in
//! `web/src/lib/effects/`, because its Docker build only sees `web/`.
//!
//! Regenerate with `UPDATE_CATALOG=1 cargo test -p oxidaw-dsp --test catalog`.

use std::path::PathBuf;

use oxidaw_dsp::effect::{EffectDescriptor, ParamDescriptor, Scale};
use oxidaw_dsp::effects::CATALOG;
use serde_json::{json, Value};

/// Bumped when the file's shape (not its contents) changes.
const CATALOG_FORMAT: u32 = 1;

/// `x` as the JSON number with the same shortest decimal form, so `0.7f32`
/// is written as `0.7`, not as its exact `f64` widening `0.699999988…`.
fn num(x: f32) -> f64 {
    x.to_string().parse().unwrap()
}

fn param(p: &ParamDescriptor) -> Value {
    let mut value = json!({
        "id": p.id,
        "name": p.name,
        "unit": p.unit.id(),
        "min": num(p.min),
        "max": num(p.max),
        "default": num(p.default),
    });
    let (scale, options) = match p.scale {
        Scale::Linear => ("linear", None),
        Scale::Log => ("log", None),
        Scale::Choice(labels) => ("choice", Some(labels)),
    };
    value["scale"] = json!(scale);
    if let Some(labels) = options {
        value["options"] = json!(labels);
    }
    value
}

fn effect(d: &EffectDescriptor) -> Value {
    json!({
        "typeId": d.type_id,
        "id": d.id,
        "name": d.name,
        "memory": { "lines": d.memory.lines, "seconds": d.memory.seconds },
        "params": d.params.iter().map(param).collect::<Vec<_>>(),
    })
}

#[test]
fn committed_catalog_is_up_to_date() {
    let catalog = json!({
        "format": CATALOG_FORMAT,
        "effects": CATALOG.iter().map(|d| effect(d)).collect::<Vec<_>>(),
    });
    let generated = serde_json::to_string_pretty(&catalog).unwrap() + "\n";
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for path in [
        root.join("../oxidaw-project/effect-catalog.json"),
        root.join("../../web/src/lib/effects/effect-catalog.json"),
    ] {
        if std::env::var_os("UPDATE_CATALOG").is_some() {
            std::fs::write(&path, &generated).unwrap();
            continue;
        }
        let committed = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            committed == generated,
            "{} is stale: run `UPDATE_CATALOG=1 cargo test -p oxidaw-dsp --test catalog`",
            path.display()
        );
    }
}

//! The native half of the parity test (ADR-0018 §7): render the fixture
//! and compare the SHA-256 of its `f32` samples with `parity.json`, which
//! the browser's `web/e2e/parity.spec.ts` checks against too.
//! `UPDATE_PARITY=1` rewrites `parity.json` after a deliberate DSP change.

use std::path::Path;

use oxidaw_render::{render, Assets, RenderOptions};
use sha2::{Digest, Sha256};

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/parity");

#[derive(serde::Serialize, serde::Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct Parity {
    frames: usize,
    sample_rate: u32,
    sha256: String,
}

#[test]
fn the_fixture_renders_to_the_committed_hash() {
    let dir = Path::new(FIXTURE);
    let text = std::fs::read_to_string(dir.join("project.json")).unwrap();
    let project = oxidaw_project::load(&text).unwrap();
    let assets = Assets::from_dir(&project, dir).unwrap();
    let rendered = render(&project, &assets, &RenderOptions::default()).unwrap();

    let mut hasher = Sha256::new();
    for sample in &rendered.samples {
        hasher.update(sample.to_le_bytes());
    }
    let actual = Parity {
        frames: rendered.frames(),
        sample_rate: rendered.sample_rate,
        sha256: hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
    };

    let path = dir.join("parity.json");
    if std::env::var_os("UPDATE_PARITY").is_some() {
        std::fs::write(&path, serde_json::to_string_pretty(&actual).unwrap() + "\n").unwrap();
    }
    let committed: Parity = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(
        actual, committed,
        "the render no longer matches parity.json; if the DSP changed on purpose, run with UPDATE_PARITY=1"
    );
}

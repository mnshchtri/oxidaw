//! Versioned project document format (schema v9): the JSON a project is
//! saved as, in the browser today (IndexedDB) and on the server from M5.
//!
//! Per `docs/adr/0008-project-sessions-local-persistence.md`, the *live*
//! editing model and undo stack live in TypeScript on the main thread
//! (`web/src/lib/project/`). This crate owns the *document format*: the
//! serde types, validation, and migrations, so that native code
//! (`oxidaw-render` at M6, `oxidaw-server` at M5) reads exactly what the
//! browser writes. `tests/fixtures/project-v9.json` is the golden document
//! both sides test against; `project-v1.json` to `project-v8.json` are kept
//! to test migration.
//!
//! ADR-0007's CRDT-readiness rules still apply: every addressable entity
//! carries a stable UUID, and nothing is addressed by array position.

#![warn(missing_docs)]

pub mod audio;
#[cfg(target_arch = "wasm32")]
pub mod decoder_abi;
pub mod effects;
pub mod presets;
pub mod tempo;

pub use effects::{EffectInstance, MAX_CHAIN_EFFECTS};
pub use presets::{load_preset, Preset, PresetEffect};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// The schema version this crate writes, and the newest it can read.
pub const SCHEMA_VERSION: u32 = 9;

/// Inclusive tempo range accepted by validation, in beats per minute.
pub const TEMPO_RANGE_BPM: (f64, f64) = (20.0, 999.0);

/// Maximum entries in each of [`Project::tempo_map`] and [`Project::meter_map`].
pub const MAX_MAP_ENTRIES: usize = 1024;

/// Inclusive track volume range, in dB. The bottom of the range is treated
/// as silence (−∞ dB) by the engine rather than as literally −60 dB.
pub const VOLUME_RANGE_DB: (f64, f64) = (-60.0, 6.0);

/// Inclusive clip gain range, in dB (ADR-0016 §1). As with track volume,
/// the bottom of the range means silence.
pub const CLIP_GAIN_RANGE_DB: (f64, f64) = (-60.0, 12.0);

/// Maximum project/track name length, in characters (not bytes).
pub const MAX_NAME_CHARS: usize = 100;

/// A whole project: one session's worth of tracks plus its musical settings.
//
// `rename_all = "camelCase"` makes the JSON keys match TypeScript
// conventions (`schemaVersion`, `tempoMap`, …) while the Rust fields stay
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
    /// Tempo changes, from beat 0 onwards (ADR-0010).
    pub tempo_map: Vec<TempoPoint>,
    /// Time signature changes, from bar 0 onwards (ADR-0010).
    pub meter_map: Vec<MeterChange>,
    /// Session sample rate the project was created at, in Hz.
    pub sample_rate: u32,
    /// Tracks in display order (top to bottom). Order is meaningful for
    /// display only; tracks are addressed by [`Track::id`], never by index.
    pub tracks: Vec<Track>,
    /// Imported audio files, referenced by an audio [`Clip`]'s `asset_id`.
    /// The original bytes live outside the document (OPFS in the browser;
    /// ADR-0009). A note clip references no asset (ADR-0019 §1).
    pub assets: Vec<Asset>,
    /// The master bus's effect chain, in processing order (ADR-0011).
    pub master_effects: Vec<EffectInstance>,
    /// The loop region, used by Loop and Punch (ADR-0015); `None` until
    /// one is drawn. `loop` is a Rust keyword, hence the rename.
    #[serde(rename = "loop")]
    pub loop_region: Option<LoopRegion>,
    /// Whether playback repeats the loop region.
    pub loop_enabled: bool,
    /// Whether recording keeps only what's inside the loop region.
    pub punch_enabled: bool,
}

/// A stretch of the song in quarter-note beats, so it keeps its bars
/// through tempo changes (ADR-0015 §1).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopRegion {
    /// Where the region starts.
    pub start_beat: f64,
    /// Where it ends; after `start_beat`.
    pub end_beat: f64,
}

/// One imported audio file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Asset {
    /// Stable asset identity; also the original file's storage key.
    pub id: Uuid,
    /// User-visible name (the file name without its extension, initially).
    pub name: String,
    /// The imported file's name, kept for its extension (a decoder hint).
    pub file_name: String,
    /// The imported file's MIME type as the browser reported it (may be empty).
    pub mime_type: String,
    /// Size of the original file in bytes.
    pub size_bytes: u64,
    /// The file's own sample rate, before resampling to the project rate.
    pub source_sample_rate: u32,
    /// Channels after decoding: 1 or 2 (extra channels are dropped).
    pub channels: u16,
    /// Length in frames at the *project* sample rate.
    pub frames: u64,
}

/// One played note, inside a note clip (ADR-0019 §1).
///
/// A note is musical, so it is measured in quarter-note beats like a clip's
/// [`Clip::start_beat`], not in frames: it stays on its pitch and its place
/// in the bar when the tempo changes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    /// Stable note identity, for editing and undo.
    pub id: Uuid,
    /// MIDI pitch, 0 (C−1) to 127 (G9).
    pub pitch: u8,
    /// Where the note starts on its track's timeline, in quarter-note beats.
    pub start_beat: f64,
    /// How long it is held, in quarter-note beats; never 0.
    pub length_beats: f64,
    /// Loudness in 0.0 to 1.0, mapped to gain on the way to the audio path.
    pub velocity: f64,
}

/// A region on a track's timeline. It is either a piece of an [`Asset`] on an
/// audio track, or a group of [`Note`]s on a MIDI track (ADR-0019 §1); never
/// both, and never neither. The `asset_id`/`offset_frames`/`length_frames`/
/// `fade_*_frames` fields describe audio, and the `notes` describe MIDI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    /// Stable clip identity.
    pub id: Uuid,
    /// The asset this clip plays, or `None` for a note clip.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<Uuid>,
    /// Timeline position of the clip's first frame, in quarter-note beats.
    pub start_beat: f64,
    /// Offset into the asset where the clip starts playing.
    pub offset_frames: u64,
    /// Clip length; `offset_frames + length_frames` must not pass the asset's end.
    /// On a note clip this is the *drawn* region, which the editor keeps equal
    /// to the span of the notes: the engine and `end_frame` read the notes, so
    /// it is never what decides how long a note clip plays.
    pub length_frames: u64,
    /// Label shown on the clip; `None` shows the asset's name (ADR-0013 §3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// A muted clip doesn't play, and doesn't hide the clips under it.
    pub muted: bool,
    /// The take lane the clip is drawn in when its track is expanded
    /// (ADR-0015 §4). Display only: the latest clip on top still plays.
    pub lane: u32,
    /// Frames the clip fades in over from its start (ADR-0016 §1).
    pub fade_in_frames: u64,
    /// Frames the clip fades out over before its end;
    /// `fade_in_frames + fade_out_frames` must not pass `length_frames`.
    pub fade_out_frames: u64,
    /// Clip gain in dB, within [`CLIP_GAIN_RANGE_DB`].
    pub gain_db: f64,
    /// The notes this clip plays, or empty for an audio clip.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<Note>,
}

/// A tempo that holds from `beat` until the next point.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TempoPoint {
    /// Position in quarter-note beats from the start of the song.
    pub beat: f64,
    /// Quarter-note beats per minute, within [`TEMPO_RANGE_BPM`].
    pub bpm: f64,
}

/// A time signature, e.g. 4/4 or 6/8, that holds from the start of `bar`
/// until the next change. Anchored by bar so a change is always on a bar line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeterChange {
    /// 0-based bar where this signature starts.
    pub bar: u32,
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
    pub volume_db: f64,
    /// Constant-power pan position, −1 (left) to +1 (right).
    pub pan: f64,
    /// Channel mute.
    pub muted: bool,
    /// Channel solo.
    pub soloed: bool,
    /// Clips on this track, in no particular order. Only audio tracks have any.
    pub clips: Vec<Clip>,
    /// Insert effects, in processing order, before the volume and pan
    /// (ADR-0011).
    pub effects: Vec<EffectInstance>,
    /// Which interface input this track records (ADR-0012).
    pub input: TrackInput,
    /// Whether the track plays its input live, through its effects.
    /// Record-arm is deliberately not saved: a session never opens armed.
    pub monitor: bool,
}

/// Which audio input a track records and monitors. Serialized as `"in1"`,
/// `"in2"` or `"stereo"`; any other string fails to parse.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackInput {
    /// Input 1 (the left channel of the stream), recorded as mono. The
    /// default: a guitar or microphone in an interface's first input.
    #[default]
    In1,
    /// Input 2 (the right channel), recorded as mono.
    In2,
    /// Both inputs, recorded as one stereo file.
    Stereo,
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
    // Each step upgrades a document by one version, so any older document
    // walks the chain up to the current one.
    let mut value = value;
    if version == 1 {
        value = migrate_v1_to_v2(value)?;
    }
    if version <= 2 {
        value = migrate_v2_to_v3(value)?;
    }
    if version <= 3 {
        value = migrate_v3_to_v4(value)?;
    }
    if version <= 4 {
        value = migrate_v4_to_v5(value)?;
    }
    if version <= 5 {
        value = migrate_v5_to_v6(value)?;
    }
    if version <= 6 {
        value = migrate_v6_to_v7(value)?;
    }
    if version <= 7 {
        value = migrate_v7_to_v8(value)?;
    }
    if version <= 8 {
        value = migrate_v8_to_v9(value)?;
    }
    let mut project: Project = serde_json::from_value(value)?;
    effects::fill_defaults(&mut project.master_effects);
    for track in &mut project.tracks {
        effects::fill_defaults(&mut track.effects);
    }
    project.validate()?;
    Ok(project)
}

/// v9 adds notes to clips, so a MIDI track can hold music (ADR-0019):
/// every existing clip is an audio clip, and `notes` is empty for all of
/// them, so nothing needs inserting.
fn migrate_v8_to_v9(mut value: serde_json::Value) -> Result<serde_json::Value, ProjectError> {
    let project = value
        .as_object_mut()
        .ok_or_else(|| ProjectError::Invalid("v8 document is not an object".into()))?;
    project.insert("schemaVersion".into(), serde_json::json!(9));
    Ok(value)
}

/// v8 adds clip fades and gain (ADR-0016): no fades, 0 dB, so every clip
/// sounds as before.
fn migrate_v7_to_v8(mut value: serde_json::Value) -> Result<serde_json::Value, ProjectError> {
    use serde_json::{json, Value};
    let malformed =
        || ProjectError::Invalid("v7 document is not an object with tracks holding clips".into());

    let project = value.as_object_mut().ok_or_else(malformed)?;
    project.insert("schemaVersion".into(), json!(8));
    let tracks = project
        .get_mut("tracks")
        .and_then(Value::as_array_mut)
        .ok_or_else(malformed)?;
    for track in tracks {
        let clips = track
            .get_mut("clips")
            .and_then(Value::as_array_mut)
            .ok_or_else(malformed)?;
        for clip in clips {
            let clip = clip.as_object_mut().ok_or_else(malformed)?;
            clip.insert("fadeInFrames".into(), json!(0));
            clip.insert("fadeOutFrames".into(), json!(0));
            clip.insert("gainDb".into(), json!(0));
        }
    }
    Ok(value)
}

/// v7 adds the loop region (ADR-0015): none drawn, Loop and Punch off, and
/// every clip on lane 0.
fn migrate_v6_to_v7(mut value: serde_json::Value) -> Result<serde_json::Value, ProjectError> {
    use serde_json::{json, Value};
    let malformed =
        || ProjectError::Invalid("v6 document is not an object with tracks holding clips".into());

    let project = value.as_object_mut().ok_or_else(malformed)?;
    project.insert("schemaVersion".into(), json!(7));
    project.insert("loop".into(), Value::Null);
    project.insert("loopEnabled".into(), json!(false));
    project.insert("punchEnabled".into(), json!(false));
    let tracks = project
        .get_mut("tracks")
        .and_then(Value::as_array_mut)
        .ok_or_else(malformed)?;
    for track in tracks {
        let clips = track
            .get_mut("clips")
            .and_then(Value::as_array_mut)
            .ok_or_else(malformed)?;
        for clip in clips {
            clip.as_object_mut()
                .ok_or_else(malformed)?
                .insert("lane".into(), json!(0));
        }
    }
    Ok(value)
}

/// v6 adds clip mute (ADR-0013): every clip plays, as before. `name` is
/// optional, so it needs nothing.
fn migrate_v5_to_v6(mut value: serde_json::Value) -> Result<serde_json::Value, ProjectError> {
    use serde_json::{json, Value};
    let malformed =
        || ProjectError::Invalid("v5 document is not an object with tracks holding clips".into());

    let project = value.as_object_mut().ok_or_else(malformed)?;
    project.insert("schemaVersion".into(), json!(6));
    let tracks = project
        .get_mut("tracks")
        .and_then(Value::as_array_mut)
        .ok_or_else(malformed)?;
    for track in tracks {
        let clips = track
            .get_mut("clips")
            .and_then(Value::as_array_mut)
            .ok_or_else(malformed)?;
        for clip in clips {
            clip.as_object_mut()
                .ok_or_else(malformed)?
                .insert("muted".into(), json!(false));
        }
    }
    Ok(value)
}

/// v5 adds recording settings per track (ADR-0012): `input` `"in1"` and
/// `monitor` false.
fn migrate_v4_to_v5(mut value: serde_json::Value) -> Result<serde_json::Value, ProjectError> {
    use serde_json::{json, Value};
    let malformed =
        || ProjectError::Invalid("v4 document is not an object with a tracks array".into());

    let project = value.as_object_mut().ok_or_else(malformed)?;
    project.insert("schemaVersion".into(), json!(5));
    let tracks = project
        .get_mut("tracks")
        .and_then(Value::as_array_mut)
        .ok_or_else(malformed)?;
    for track in tracks {
        let track = track.as_object_mut().ok_or_else(malformed)?;
        track.insert("input".into(), json!("in1"));
        track.insert("monitor".into(), json!(false));
    }
    Ok(value)
}

/// v4 adds effect chains (ADR-0011): `masterEffects`, and `effects` per
/// track, all empty in a migrated document.
fn migrate_v3_to_v4(mut value: serde_json::Value) -> Result<serde_json::Value, ProjectError> {
    use serde_json::{json, Value};
    let malformed =
        || ProjectError::Invalid("v3 document is not an object with a tracks array".into());

    let project = value.as_object_mut().ok_or_else(malformed)?;
    project.insert("schemaVersion".into(), json!(4));
    project.insert("masterEffects".into(), json!([]));
    let tracks = project
        .get_mut("tracks")
        .and_then(Value::as_array_mut)
        .ok_or_else(malformed)?;
    for track in tracks {
        track
            .as_object_mut()
            .ok_or_else(malformed)?
            .insert("effects".into(), json!([]));
    }
    Ok(value)
}

/// v2 adds `assets` (project-wide) and `clips` (per track), both empty in
/// a migrated document.
fn migrate_v1_to_v2(mut value: serde_json::Value) -> Result<serde_json::Value, ProjectError> {
    use serde_json::{json, Value};
    let malformed =
        || ProjectError::Invalid("v1 document is not an object with a tracks array".into());

    let project = value.as_object_mut().ok_or_else(malformed)?;
    project.insert("schemaVersion".into(), json!(2));
    project.insert("assets".into(), json!([]));
    let tracks = project
        .get_mut("tracks")
        .and_then(Value::as_array_mut)
        .ok_or_else(malformed)?;
    for track in tracks {
        track
            .as_object_mut()
            .ok_or_else(malformed)?
            .insert("clips".into(), json!([]));
    }
    Ok(value)
}

/// v3 replaces the single `tempoBpm`/`timeSignature` with one-entry maps,
/// and clip `startFrame`s with `startBeat`s at that tempo (ADR-0010).
fn migrate_v2_to_v3(mut value: serde_json::Value) -> Result<serde_json::Value, ProjectError> {
    use serde_json::{json, Value};
    let malformed =
        || ProjectError::Invalid("v2 document is missing tempo, meter or tracks".into());

    let project = value.as_object_mut().ok_or_else(malformed)?;
    let bpm = project
        .get("tempoBpm")
        .and_then(Value::as_f64)
        .ok_or_else(malformed)?;
    let rate = project
        .get("sampleRate")
        .and_then(Value::as_u64)
        .and_then(|r| u32::try_from(r).ok())
        .ok_or_else(malformed)?;
    let signature = project.remove("timeSignature").ok_or_else(malformed)?;
    project.remove("tempoBpm");
    project.insert("schemaVersion".into(), json!(3));
    project.insert("tempoMap".into(), json!([{ "beat": 0.0, "bpm": bpm }]));
    project.insert(
        "meterMap".into(),
        json!([{ "bar": 0, "numerator": signature["numerator"], "denominator": signature["denominator"] }]),
    );
    let tracks = project
        .get_mut("tracks")
        .and_then(Value::as_array_mut)
        .ok_or_else(malformed)?;
    for track in tracks {
        let Some(clips) = track.get_mut("clips").and_then(Value::as_array_mut) else {
            continue; // validation reports a track without clips
        };
        for clip in clips {
            let clip = clip.as_object_mut().ok_or_else(malformed)?;
            let frame = clip
                .remove("startFrame")
                .and_then(|f| f.as_u64())
                .ok_or_else(malformed)?;
            clip.insert(
                "startBeat".into(),
                json!(frames_to_beat_at(frame, bpm, rate)),
            );
        }
    }
    Ok(value)
}

/// The beat `frame` falls on at a constant `bpm` and `sample_rate`. Used by
/// the v2 → v3 migration; `web/src/lib/project/model.ts` evaluates the same
/// expression in the same order.
pub fn frames_to_beat_at(frame: u64, bpm: f64, sample_rate: u32) -> f64 {
    // u64 → f64 is exact below 2^53 frames (≈ 5,900 years at 48 kHz).
    frame as f64 * bpm / (60.0 * f64::from(sample_rate))
}

impl Project {
    /// Checks every range/consistency rule the type system can't express.
    pub fn validate(&self) -> Result<(), ProjectError> {
        let invalid = |msg: String| Err(ProjectError::Invalid(msg));

        if self.schema_version != SCHEMA_VERSION {
            return invalid(format!("schemaVersion must be {SCHEMA_VERSION}"));
        }
        validate_name("project name", &self.name)?;
        self.validate_maps()?;
        if !(8_000..=384_000).contains(&self.sample_rate) {
            return invalid(format!(
                "sample rate {} outside 8000..=384000 Hz",
                self.sample_rate
            ));
        }
        if self.updated_at_ms < self.created_at_ms {
            return invalid("updatedAtMs is earlier than createdAtMs".into());
        }
        if let Some(LoopRegion {
            start_beat,
            end_beat,
        }) = self.loop_region
        {
            // Written so NaN fails: every comparison with NaN is false.
            if !(start_beat >= 0.0 && end_beat.is_finite() && end_beat > start_beat) {
                return invalid(format!(
                    "loop region {start_beat}..{end_beat} is not a region"
                ));
            }
        }

        // One id space for tracks, assets and clips: ids are UUIDs, so a
        // collision across kinds means a corrupted document either way.
        let mut seen = std::collections::HashSet::new();
        let mut assets = std::collections::HashMap::with_capacity(self.assets.len());
        for asset in &self.assets {
            // `HashSet::insert` returns false when the value was already
            // present, which is exactly the duplicate check we need.
            if !seen.insert(asset.id) {
                return invalid(format!("duplicate id {}", asset.id));
            }
            asset.validate()?;
            assets.insert(asset.id, asset);
        }
        effects::validate_chain("the master", &self.master_effects, &mut seen)?;
        for track in &self.tracks {
            if !seen.insert(track.id) {
                return invalid(format!("duplicate id {}", track.id));
            }
            track.validate()?;
            effects::validate_chain(&format!("track {}", track.id), &track.effects, &mut seen)?;
            for clip in &track.clips {
                if !seen.insert(clip.id) {
                    return invalid(format!("duplicate id {}", clip.id));
                }
                // A clip is either audio (an asset) or MIDI (notes), and only
                // the track kind that can play it holds it (ADR-0019 §1).
                let is_audio_clip = clip.asset_id.is_some();
                if is_audio_clip == !clip.notes.is_empty() {
                    return invalid(if is_audio_clip {
                        format!("clip {} has both an asset and notes", clip.id)
                    } else {
                        format!("clip {} has neither an asset nor notes", clip.id)
                    });
                }
                if is_audio_clip != (track.kind == TrackKind::Audio) {
                    return invalid(format!(
                        "clip {} is not a {} clip",
                        clip.id,
                        if is_audio_clip { "audio" } else { "note" }
                    ));
                }
                if let Some(name) = &clip.name {
                    validate_name("clip name", name)?;
                }
                if let Some(asset_id) = clip.asset_id {
                    // let-else: bind on success, otherwise run the (diverging)
                    // else block.
                    let Some(asset) = assets.get(&asset_id) else {
                        return invalid(format!(
                            "clip {} references missing asset {}",
                            clip.id, asset_id
                        ));
                    };
                    let end = clip.offset_frames.checked_add(clip.length_frames);
                    if clip.length_frames == 0 || end.is_none_or(|end| end > asset.frames) {
                        return invalid(format!(
                            "clip {} does not fit inside asset {}",
                            clip.id, asset.id
                        ));
                    }
                }
                // `is_finite` is false for NaN and ±∞; a plain `< 0.0` would
                // let NaN through.
                if !clip.start_beat.is_finite() || clip.start_beat < 0.0 {
                    return invalid(format!(
                        "clip {} start {} is not a position",
                        clip.id, clip.start_beat
                    ));
                }
                let fades = clip.fade_in_frames.checked_add(clip.fade_out_frames);
                if fades.is_none_or(|fades| fades > clip.length_frames) {
                    return invalid(format!("clip {} fades are longer than it", clip.id));
                }
                let (lo, hi) = CLIP_GAIN_RANGE_DB;
                // `contains` is false for NaN, so it's rejected too.
                if !(lo..=hi).contains(&clip.gain_db) {
                    return invalid(format!(
                        "clip {} gain {} dB is out of range",
                        clip.id, clip.gain_db
                    ));
                }
                for note in &clip.notes {
                    // Note ids are unique across the whole document, so the
                    // id alone in a message finds the note.
                    if !seen.insert(note.id) {
                        return invalid(format!("duplicate id {}", note.id));
                    }
                    // `is_finite` is false for NaN and ±∞; a plain `< 0.0`
                    // would let NaN through and call it a position.
                    if !note.start_beat.is_finite() || note.start_beat < 0.0 {
                        return invalid(format!(
                            "note {} start {} is not a position",
                            note.id, note.start_beat
                        ));
                    }
                    if !note.length_beats.is_finite() || note.length_beats <= 0.0 {
                        return invalid(format!(
                            "note {} length {} is not a duration",
                            note.id, note.length_beats
                        ));
                    }
                    // A closed range, so NaN is rejected like any other
                    // out-of-range value.
                    if !(0.0..=1.0).contains(&note.velocity) {
                        return invalid(format!(
                            "note {} velocity {} is out of range",
                            note.id, note.velocity
                        ));
                    }
                    // `pitch` is a `u8`, so it is already ≤ 127, the top of
                    // the MIDI range: the type is the check.
                }
            }
        }
        Ok(())
    }

    fn validate_maps(&self) -> Result<(), ProjectError> {
        let invalid = |msg: String| Err(ProjectError::Invalid(msg));

        if self.tempo_map.is_empty() || self.tempo_map.len() > MAX_MAP_ENTRIES {
            return invalid(format!("tempo map needs 1..={MAX_MAP_ENTRIES} points"));
        }
        if self.tempo_map[0].beat != 0.0 {
            return invalid("tempo map must start at beat 0".into());
        }
        let (lo, hi) = TEMPO_RANGE_BPM;
        for point in &self.tempo_map {
            if !(lo..=hi).contains(&point.bpm) {
                return invalid(format!("tempo {} outside {lo}..={hi} BPM", point.bpm));
            }
            if !point.beat.is_finite() {
                return invalid(format!("tempo point at {} is not a position", point.beat));
            }
        }
        // `windows(2)` yields every overlapping pair `[a, b]` of neighbours.
        // NaN positions were rejected above, so `<=` is a total order here.
        if self.tempo_map.windows(2).any(|w| w[1].beat <= w[0].beat) {
            return invalid("tempo map positions must be strictly increasing".into());
        }

        if self.meter_map.is_empty() || self.meter_map.len() > MAX_MAP_ENTRIES {
            return invalid(format!("meter map needs 1..={MAX_MAP_ENTRIES} changes"));
        }
        if self.meter_map[0].bar != 0 {
            return invalid("meter map must start at bar 0".into());
        }
        for change in &self.meter_map {
            if !(1..=32).contains(&change.numerator) {
                return invalid(format!(
                    "time signature numerator {} outside 1..=32",
                    change.numerator
                ));
            }
            if !(change.denominator.is_power_of_two() && change.denominator <= 32) {
                return invalid(format!(
                    "time signature denominator {} is not one of 1, 2, 4, 8, 16, 32",
                    change.denominator
                ));
            }
        }
        if self.meter_map.windows(2).any(|w| w[1].bar <= w[0].bar) {
            return invalid("meter map bars must be strictly increasing".into());
        }
        Ok(())
    }
}

impl Asset {
    fn validate(&self) -> Result<(), ProjectError> {
        let invalid = |msg: String| Err(ProjectError::Invalid(msg));

        validate_name("asset name", &self.name)?;
        if !matches!(self.channels, 1 | 2) {
            return invalid(format!(
                "asset {} has {} channels, not 1 or 2",
                self.id, self.channels
            ));
        }
        if self.frames == 0 {
            return invalid(format!("asset {} is empty", self.id));
        }
        if self.source_sample_rate == 0 {
            return invalid(format!("asset {} has no source sample rate", self.id));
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

pub(crate) fn validate_name(what: &str, name: &str) -> Result<(), ProjectError> {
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

    const FIXTURE: &str = include_str!("../tests/fixtures/project-v9.json");
    const FIXTURE_V8: &str = include_str!("../tests/fixtures/project-v8.json");
    const FIXTURE_V7: &str = include_str!("../tests/fixtures/project-v7.json");
    const FIXTURE_V6: &str = include_str!("../tests/fixtures/project-v6.json");
    const FIXTURE_V5: &str = include_str!("../tests/fixtures/project-v5.json");
    const FIXTURE_V4: &str = include_str!("../tests/fixtures/project-v4.json");
    const FIXTURE_V3: &str = include_str!("../tests/fixtures/project-v3.json");
    const FIXTURE_V2: &str = include_str!("../tests/fixtures/project-v2.json");
    const FIXTURE_V1: &str = include_str!("../tests/fixtures/project-v1.json");

    fn fixture() -> Project {
        load(FIXTURE).expect("golden fixture loads")
    }

    #[test]
    fn golden_fixture_loads_and_round_trips() {
        let project = fixture();
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert_eq!(project.tracks.len(), 3);
        assert_eq!(project.tracks[2].kind, TrackKind::DrumMachine);
        assert_eq!(
            project.tracks[0].clips[0].asset_id,
            Some(project.assets[0].id)
        );
        assert_eq!(project.tracks[0].effects[1].effect_type, "parametric_eq");
        assert!(!project.tracks[0].effects[1].enabled);
        assert_eq!(project.master_effects.len(), 1);
        assert_eq!(project.tracks[0].input, TrackInput::In2);
        assert!(project.tracks[0].monitor);
        assert_eq!(project.tracks[1].input, TrackInput::Stereo);
        let clips = &project.tracks[0].clips;
        assert_eq!(clips[0].name.as_deref(), Some("Chorus"));
        assert!(!clips[0].muted);
        assert_eq!(clips[1].name, None);
        assert!(clips[1].muted);
        assert_eq!(clips[1].lane, 2);
        assert_eq!(
            (clips[0].fade_in_frames, clips[0].fade_out_frames),
            (4800, 9600)
        );
        assert_eq!(clips[0].gain_db, -3.5);
        assert_eq!(clips[1].gain_db, 6.0);
        assert_eq!(
            project.loop_region,
            Some(LoopRegion {
                start_beat: 8.0,
                end_beat: 24.0
            })
        );
        assert!(project.loop_enabled);
        assert!(!project.punch_enabled);

        // A note clip: an instrument track holding music, with no asset
        // (ADR-0019 §1). The drum machine holds one too, which is the same
        // shape the step sequencer of 7c will write.
        for track in &project.tracks[1..] {
            assert!(!track.clips.is_empty(), "{:?} has a note clip", track.kind);
            let clip = &track.clips[0];
            assert_eq!(clip.asset_id, None);
            assert!(!clip.notes.is_empty());
            assert_eq!(
                (
                    clip.offset_frames,
                    clip.fade_in_frames,
                    clip.fade_out_frames
                ),
                (0, 0, 0)
            );
        }
        let riff = &project.tracks[1].clips[0];
        assert_eq!(riff.name.as_deref(), Some("Chorus riff"));
        assert_eq!(riff.notes.len(), 4);
        assert_eq!((riff.notes[0].pitch, riff.notes[3].pitch), (60, 72));
        assert_eq!(
            (riff.notes[0].start_beat, riff.notes[0].length_beats),
            (4.0, 1.0)
        );
        assert_eq!(riff.notes[3].velocity, 1.0);
        // The audio clips on track 0 carry no notes, and the drum track's
        // single clip has no name.
        assert!(project.tracks[0].clips.iter().all(|c| c.notes.is_empty()));
        assert_eq!(project.tracks[2].clips[0].name, None);
        assert_eq!(project.tracks[2].clips[0].notes[2].pitch, 38);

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
        let json = FIXTURE.replacen("\"schemaVersion\":9", "\"schemaVersion\":10", 1);
        assert!(matches!(
            load(&json),
            Err(ProjectError::UnsupportedVersion { found: 10 })
        ));
    }

    #[test]
    fn migrates_v1_documents() {
        let project = load(FIXTURE_V1).expect("v1 fixture migrates");
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert!(project.assets.is_empty());
        assert!(project.tracks.iter().all(|t| t.clips.is_empty()));
        assert_eq!(project.tracks[1].volume_db, -6.5);
        assert_eq!(
            project.tempo_map,
            [TempoPoint {
                beat: 0.0,
                bpm: 120.0
            }]
        );
    }

    #[test]
    fn migrates_v2_documents() {
        let project = load(FIXTURE_V2).expect("v2 fixture migrates");
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert_eq!(
            project.tempo_map,
            [TempoPoint {
                beat: 0.0,
                bpm: 120.0
            }]
        );
        assert_eq!(
            project.meter_map,
            [MeterChange {
                bar: 0,
                numerator: 4,
                denominator: 4
            }]
        );
        // startFrame 96_000 at 120 BPM and 48 kHz is 2 s, beat 4 (bar 2).
        let clip = &project.tracks[0].clips[0];
        assert_eq!(clip.start_beat, 4.0);
        let map = tempo::TempoMap::new(&project.tempo_map, &project.meter_map);
        assert_eq!(
            map.beat_to_frame(clip.start_beat, project.sample_rate),
            96_000
        );
    }

    #[test]
    fn migrates_v3_documents_to_empty_chains() {
        let project = load(FIXTURE_V3).expect("v3 fixture migrates");
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert!(project.master_effects.is_empty());
        assert!(project.tracks.iter().all(|t| t.effects.is_empty()));
        assert_eq!(project.tracks[0].clips.len(), 1);
    }

    #[test]
    fn migrates_v4_documents_to_input_one_unmonitored() {
        let project = load(FIXTURE_V4).expect("v4 fixture migrates");
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert!(project
            .tracks
            .iter()
            .all(|t| t.input == TrackInput::In1 && !t.monitor));
        assert_eq!(project.tracks[0].effects.len(), 2);
    }

    #[test]
    fn migrates_v5_documents_to_unmuted_clips() {
        let project = load(FIXTURE_V5).expect("v5 fixture migrates");
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        let clip = &project.tracks[0].clips[0];
        assert!(!clip.muted);
        assert_eq!(clip.name, None);
        // An absent name stays absent when saved again.
        assert!(!serde_json::to_string(clip).unwrap().contains("\"name\""));
    }

    #[test]
    fn migrates_v6_documents_without_a_loop_region() {
        let project = load(FIXTURE_V6).expect("v6 fixture migrates");
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert_eq!(project.loop_region, None);
        assert!(!project.loop_enabled && !project.punch_enabled);
        assert!(project.tracks[0].clips.iter().all(|c| c.lane == 0));
        assert!(serde_json::to_string(&project)
            .unwrap()
            .contains("\"loop\":null"));
    }

    #[test]
    fn migrates_v7_documents_to_unfaded_clips_at_0_db() {
        let project = load(FIXTURE_V7).expect("v7 fixture migrates");
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        assert!(project.tracks[0]
            .clips
            .iter()
            .all(|c| c.fade_in_frames == 0 && c.fade_out_frames == 0 && c.gain_db == 0.0));
        assert_eq!(project.tracks[0].clips[1].lane, 2, "v7 fields are kept");
    }

    #[test]
    fn migrates_v8_documents_to_clips_without_notes() {
        let project = load(FIXTURE_V8).expect("v8 fixture migrates");
        assert_eq!(project.schema_version, SCHEMA_VERSION);
        // Every v8 clip is an audio clip, and `notes` is absent rather than
        // empty on the wire, so a reserialized v9 document of a migrated
        // project is byte-identical to the v8 one apart from its version.
        assert!(project
            .tracks
            .iter()
            .flat_map(|t| &t.clips)
            .all(|c| c.notes.is_empty() && c.asset_id.is_some()));
        let reserialized = serde_json::to_string(&project).unwrap();
        assert!(!reserialized.contains("notes"));
        assert!(!reserialized.contains("\"assetId\":null"));
    }

    #[test]
    fn rejects_loop_regions_that_are_not_regions() {
        for (start_beat, end_beat) in [(8.0, 8.0), (8.0, 4.0), (-1.0, 4.0), (0.0, f64::NAN)] {
            let mut project = fixture();
            project.loop_region = Some(LoopRegion {
                start_beat,
                end_beat,
            });
            assert!(project.validate().is_err(), "{start_beat}..{end_beat}");
        }
    }

    #[test]
    fn rejects_blank_clip_names() {
        let mut project = fixture();
        project.tracks[0].clips[0].name = Some("   ".into());
        assert!(project.validate().is_err());
    }

    #[test]
    fn rejects_unknown_track_inputs() {
        let json = FIXTURE.replacen("\"input\":\"in2\"", "\"input\":\"in3\"", 1);
        assert!(matches!(load(&json), Err(ProjectError::Malformed(_))));
    }

    #[test]
    fn missing_effect_params_take_their_defaults() {
        let project = fixture();
        let eq3 = &project.tracks[0].effects[0];
        assert_eq!(eq3.params.len(), 8);
        assert_eq!(eq3.params["low_gain"], 3.0);
        assert_eq!(eq3.params["low_freq"], 120.0);
        assert_eq!(project.tracks[0].effects[1].params.len(), 16);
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
        let cases: [fn(&mut Project); 56] = [
            |p| p.tempo_map[0].bpm = 10.0,
            |p| p.tempo_map[1].bpm = f64::NAN,
            |p| p.tempo_map[0].beat = 1.0,
            |p| p.tempo_map[1].beat = 0.0, // not after the first point
            |p| p.tempo_map[1].beat = f64::INFINITY,
            |p| p.tempo_map.clear(),
            |p| p.meter_map[0].denominator = 3,
            |p| p.meter_map[1].numerator = 0,
            |p| p.meter_map[0].bar = 1,
            |p| p.meter_map[1].bar = 0,
            |p| p.meter_map.clear(),
            |p| p.name = "   ".into(),
            |p| p.tracks[0].volume_db = f64::NAN,
            |p| p.tracks[0].pan = 1.5,
            |p| p.tracks[0].color = "red".into(),
            |p| p.updated_at_ms = p.created_at_ms - 1,
            |p| p.assets[0].channels = 3,
            |p| p.assets[0].frames = 0,
            |p| p.assets[0].id = p.tracks[0].id,
            |p| p.tracks[0].clips[0].asset_id = Some(p.tracks[1].id),
            |p| p.tracks[0].clips[0].length_frames = 0,
            |p| p.tracks[0].clips[0].offset_frames = 16_001, // 16_001 + 144_000 > 160_000
            |p| p.tracks[0].clips[0].start_beat = -1.0,
            |p| p.tracks[0].clips[0].start_beat = f64::NAN,
            |p| p.tracks[0].clips[0].fade_in_frames = 144_001,
            |p| {
                p.tracks[0].clips[0].fade_in_frames = 100_000;
                p.tracks[0].clips[0].fade_out_frames = 44_001;
            },
            |p| p.tracks[0].clips[0].fade_out_frames = u64::MAX,
            |p| p.tracks[0].clips[0].gain_db = 12.5,
            |p| p.tracks[0].clips[0].gain_db = -61.0,
            |p| p.tracks[0].clips[0].gain_db = f64::NAN,
            |p| {
                // An audio clip on an instrument track: it has an asset, so
                // it needs an audio track to live on.
                let clip = p.tracks[0].clips.remove(0);
                p.tracks[1].clips.push(clip);
            },
            // Note clips and their notes (ADR-0019 §1).
            |p| {
                let clip = p.tracks[1].clips[0].clone();
                p.tracks[0].clips.push(clip); // notes on an audio track
            },
            |p| {
                let clip = p.tracks[0].clips.remove(0);
                p.tracks[2].clips.push(clip); // audio on a drum machine
            },
            |p| p.tracks[1].clips[0].notes[0].start_beat = -1.0,
            |p| p.tracks[1].clips[0].notes[0].start_beat = f64::NAN,
            |p| p.tracks[1].clips[0].notes[0].length_beats = 0.0,
            |p| p.tracks[1].clips[0].notes[0].length_beats = f64::NAN,
            |p| p.tracks[1].clips[0].notes[0].length_beats = -1.0,
            |p| p.tracks[1].clips[0].notes[0].length_beats = f64::INFINITY,
            |p| p.tracks[1].clips[0].notes[0].velocity = 1.001,
            |p| p.tracks[1].clips[0].notes[0].velocity = -0.001,
            |p| p.tracks[1].clips[0].notes[0].velocity = f64::NAN,
            |p| p.tracks[1].clips[0].notes[0].id = p.tracks[0].clips[0].id,
            |p| p.tracks[1].clips[0].notes[1].id = p.tracks[1].clips[0].notes[0].id,
            |p| {
                // One id in two note clips, on two tracks.
                let id = p.tracks[1].clips[0].notes[0].id;
                p.tracks[2].clips[0].notes[0].id = id;
            },
            |p| p.tracks[1].clips[0].asset_id = Some(p.assets[0].id), // both
            |p| p.tracks[1].clips[0].notes.clear(),                   // neither
            |p| p.tracks[0].clips[0].asset_id = None,                 // an audio clip, emptied
            |p| p.tracks[0].effects[0].effect_type = "flanger9000".into(),
            |p| {
                p.tracks[0].effects[0].params.insert("nope".into(), 0.0);
            },
            |p| {
                p.tracks[0].effects[0]
                    .params
                    .insert("low_gain".into(), 30.0);
            },
            |p| {
                p.tracks[0].effects[0]
                    .params
                    .insert("low_gain".into(), f64::NAN);
            },
            |p| {
                p.tracks[0].effects[1]
                    .params
                    .insert("band1_shape".into(), 1.5);
            },
            |p| p.master_effects[0].id = p.tracks[0].id,
            |p| {
                let effect = p.tracks[0].effects[0].clone();
                p.tracks[1].effects.push(effect); // same id twice
            },
            |p| {
                let effect = p.master_effects[0].clone();
                p.master_effects = (0..=MAX_CHAIN_EFFECTS)
                    .map(|n| EffectInstance {
                        id: Uuid::from_u128(n as u128 + 1),
                        ..effect.clone()
                    })
                    .collect();
            },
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

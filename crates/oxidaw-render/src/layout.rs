//! A project as the engine's tables (ADR-0018 §2): the one-shot part of
//! the web app's `ArrangementSync` and `EffectSync`, ported rule for rule.
//! A render starts from a fresh engine, so slots and effect instances are
//! simply handed out in order; there's nothing to reuse or retire.

use std::collections::HashMap;

use oxidaw_engine::shm::{
    ClipEntry, EffectEntry, NoteEntry, TempoSegment, MAX_CLIPS, MAX_EFFECTS, MAX_EFFECT_PARAMS,
    MAX_INSERTS, MAX_NOTES, MAX_TEMPO_SEGMENTS, MAX_TRACKS,
};
use oxidaw_project::effects::{catalog, EffectInstance, EffectType, ParamType};
use oxidaw_project::tempo::TempoMap;
use oxidaw_project::{Project, TrackKind, CLIP_GAIN_RANGE_DB, VOLUME_RANGE_DB};
use uuid::Uuid;

use crate::spans::{playback_spans, FadedClip};

/// `10^(dB/20)`, in `f64` like the web's `dbToLinear`.
#[must_use]
pub fn db_to_linear(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

/// A clip's linear gain; the bottom of the range means −∞ dB.
#[must_use]
pub fn clip_gain(gain_db: f64) -> f64 {
    if gain_db > CLIP_GAIN_RANGE_DB.0 {
        db_to_linear(gain_db)
    } else {
        0.0
    }
}

/// The automatic crossfade where clips meet (ADR-0016 §3): 10 ms.
#[must_use]
pub fn auto_crossfade_frames(sample_rate: u32) -> i64 {
    // `f64::round` rounds half away from zero, `Math.round` half up: the
    // same for the non-negative values here.
    (0.01 * f64::from(sample_rate)).round() as i64
}

/// One track's engine slot and levels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SlotLevels {
    /// Engine slot, `0..MAX_TRACKS`.
    pub slot: u32,
    /// Linear gain with mute and solo folded in.
    pub gain: f32,
    /// Pan, −1 to +1.
    pub pan: f32,
}

/// One effect's memory needs: which entry, and how many `f32`s.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EffectMemory {
    /// Index into [`Layout::effects`].
    pub entry: usize,
    /// Length in `f32`s.
    pub len: usize,
}

/// Everything a render publishes, before sample memory is laid out.
#[derive(Debug, Clone, PartialEq)]
pub struct Layout {
    /// Audio and instrument tracks with a slot, in project order.
    pub slots: Vec<SlotLevels>,
    /// Clip records, sorted by track slot. `buffer_id` is the index of the
    /// asset in [`Layout::assets`].
    pub clips: Vec<ClipEntry>,
    /// Note records (ADR-0019 §2), sorted by track slot and then start frame.
    pub notes: Vec<NoteEntry>,
    /// The assets the clips play, in first-use order.
    pub assets: Vec<Uuid>,
    /// Effect records. `arena_offset` is still 0: it depends on where the
    /// PCM ends, so [`Layout::effect_memory`] says what to allocate.
    pub effects: Vec<EffectEntry>,
    /// Effects needing memory.
    pub effect_memory: Vec<EffectMemory>,
    /// The tempo table.
    pub tempo: Vec<TempoSegment>,
    /// One past the last frame any clip or note plays; 0 if nothing plays.
    pub end_frame: u64,
}

impl Layout {
    /// Builds the tables for `project` at its own sample rate.
    #[must_use]
    pub fn of(project: &Project) -> Self {
        let sample_rate = project.sample_rate;
        // Audio tracks play clips and instrument tracks play notes; both
        // take a slot, in project order, as `ArrangementSync` assigns them.
        let audio_tracks: Vec<_> = project
            .tracks
            .iter()
            .filter(|t| matches!(t.kind, TrackKind::Audio | TrackKind::Instrument))
            .take(MAX_TRACKS as usize)
            .collect();
        let any_solo = project.tracks.iter().any(|t| t.soloed);
        let slots = audio_tracks
            .iter()
            .zip(0u32..)
            .map(|(track, slot)| {
                let audible = !track.muted && (!any_solo || track.soloed);
                let gain = if audible && track.volume_db > VOLUME_RANGE_DB.0 {
                    db_to_linear(track.volume_db)
                } else {
                    0.0
                };
                SlotLevels {
                    slot,
                    gain: gain as f32,
                    pan: track.pan as f32,
                }
            })
            .collect();

        let tempo_map = TempoMap::new(&project.tempo_map, &project.meter_map);
        let auto_frames = auto_crossfade_frames(sample_rate);
        let mut assets = Vec::new();
        let mut buffer_ids = HashMap::new();
        let mut clips = Vec::new();
        let mut notes = Vec::new();
        for (track, slot) in audio_tracks.iter().zip(0u32..) {
            // A note clip has no asset; its notes become note records.
            // The latest clip doesn't hide the others (they're not audio),
            // but a muted clip doesn't play.
            for clip in track.clips.iter().filter(|c| !c.muted) {
                for note in &clip.notes {
                    let start = tempo_map.beat_to_frame(note.start_beat, sample_rate);
                    let end =
                        tempo_map.beat_to_frame(note.start_beat + note.length_beats, sample_rate);
                    let length = end.saturating_sub(start).max(1);
                    if start.saturating_add(length) > u64::from(u32::MAX) {
                        continue;
                    }
                    notes.push(NoteEntry {
                        track_slot: slot,
                        note_id: 0,
                        pitch: u32::from(note.pitch),
                        velocity: note.velocity as f32,
                        start_frame: start as u32,
                        length_frames: length as u32,
                    });
                }
            }
            let starts: Vec<u64> = track
                .clips
                .iter()
                .map(|c| tempo_map.beat_to_frame(c.start_beat, sample_rate))
                .collect();
            let stacked: Vec<FadedClip> = track
                .clips
                .iter()
                .zip(&starts)
                .map(|(c, &start)| FadedClip {
                    start: to_i64(start),
                    length: to_i64(c.length_frames),
                    muted: c.muted,
                    fade_in: to_i64(c.fade_in_frames),
                    fade_out: to_i64(c.fade_out_frames),
                    silent: false,
                })
                .collect();
            let spans = playback_spans(&stacked, auto_frames);
            for ((clip, &start), spans) in track.clips.iter().zip(&starts).zip(spans) {
                // A note clip has no asset (its notes were collected above);
                // skipping it here rather than relying on the track kind
                // keeps the invariant local.
                let Some(asset_id) = clip.asset_id else {
                    continue;
                };
                if start.saturating_add(clip.length_frames) > u64::from(u32::MAX)
                    || spans.is_empty()
                {
                    continue;
                }
                let buffer_id = *buffer_ids.entry(asset_id).or_insert_with(|| {
                    assets.push(asset_id);
                    assets.len() as u32 - 1
                });
                let gain = clip_gain(clip.gain_db) as f32;
                for span in spans {
                    // `as u32` wraps like a `Uint32Array` store; every value
                    // here is in range once the clip is.
                    clips.push(ClipEntry {
                        buffer_id,
                        track_slot: slot,
                        start_frame: span.start as u32,
                        length_frames: (span.end - span.start) as u32,
                        source_offset_frames: (to_i64(clip.offset_frames) + span.start
                            - to_i64(start)) as u32,
                        gain,
                        fade_in_frames: span.fade_in as u32,
                        fade_out_frames: span.fade_out as u32,
                    });
                }
            }
        }
        // Already in slot order, as tracks were walked in slot order; the
        // web sorts stably by slot, which leaves this order as it is.
        clips.truncate(MAX_CLIPS as usize);
        // The engine indexes each slot's notes as one run sorted by start,
        // and breaks ties in project order: a stable sort, like the web's.
        notes.sort_by_key(|n| (n.track_slot, n.start_frame));
        notes.truncate(MAX_NOTES as usize);
        for (id, note) in (0u32..).zip(&mut notes) {
            note.note_id = id;
        }
        let end_frame = clips
            .iter()
            .map(|c| (c.start_frame, c.length_frames))
            .chain(notes.iter().map(|n| (n.start_frame, n.length_frames)))
            .map(|(start, length)| u64::from(start) + u64::from(length))
            .max()
            .unwrap_or(0);

        let mut chains: Vec<(u32, &[EffectInstance])> = vec![(0, &project.master_effects)];
        for (track, slot) in audio_tracks.iter().zip(0u32..) {
            chains.push((1 + slot, &track.effects));
        }
        let (effects, effect_memory) = effect_layout(&chains, sample_rate);

        let tempo = tempo_map
            .engine_segments(sample_rate)
            .into_iter()
            .take(MAX_TEMPO_SEGMENTS as usize)
            .map(|(start_frame, seconds_per_beat)| TempoSegment {
                start_frame: start_frame as u32,
                seconds_per_beat: seconds_per_beat as f32,
            })
            .collect();

        Self {
            slots,
            clips,
            notes,
            assets,
            effects,
            effect_memory,
            tempo,
            end_frame,
        }
    }
}

/// Frames as `i64`; project frames are far below `i64::MAX`, so this only
/// saturates on a document that couldn't play anyway.
fn to_i64(frames: u64) -> i64 {
    i64::try_from(frames).unwrap_or(i64::MAX)
}

/// The effect table for `chains` (chain number, effects), as `EffectSync`
/// lays it out for a fresh engine: instance slots and epochs in order, the
/// first eight effects of each chain, an unknown type skipped but still
/// taking its position.
fn effect_layout(
    chains: &[(u32, &[EffectInstance])],
    sample_rate: u32,
) -> (Vec<EffectEntry>, Vec<EffectMemory>) {
    let mut entries = Vec::new();
    let mut memory = Vec::new();
    for &(chain, effects) in chains {
        for (effect, position) in effects.iter().take(MAX_INSERTS as usize).zip(0u32..) {
            let Some(kind) = catalog().get(&effect.effect_type) else {
                continue;
            };
            let slot = entries.len() as u32;
            if slot >= MAX_EFFECTS {
                continue;
            }
            let len = kind.memory_len(sample_rate);
            if len > 0 {
                memory.push(EffectMemory {
                    entry: entries.len(),
                    len,
                });
            }
            entries.push(EffectEntry {
                instance_slot: slot,
                type_id: kind.type_id,
                epoch: slot + 1,
                chain,
                position,
                enabled: effect.enabled,
                arena_offset: 0,
                arena_len: len as u32,
                params: param_values(kind, effect),
            });
        }
    }
    (entries, memory)
}

/// `effect`'s parameters in engine index order, each clamped to its range.
fn param_values(kind: &EffectType, effect: &EffectInstance) -> [f32; MAX_EFFECT_PARAMS] {
    let mut values = [0.0; MAX_EFFECT_PARAMS];
    for (value, param) in values.iter_mut().zip(&kind.params) {
        let raw = effect
            .params
            .get(&param.id)
            .copied()
            .unwrap_or(param.default);
        *value = clamp_param(param, raw) as f32;
    }
    values
}

/// Mirrors `clampParam` in the web catalog: NaN is the default, a choice
/// rounds to the nearest whole value, half up.
#[must_use]
pub fn clamp_param(param: &ParamType, value: f64) -> f64 {
    if value.is_nan() {
        return param.default;
    }
    let clamped = param.max.min(param.min.max(value));
    if param.scale == "choice" {
        // `Math.round` rounds a tie up, `f64::round` away from zero: they
        // differ only on negative ties.
        let rounded = clamped.round();
        if rounded - clamped == -0.5 {
            rounded + 1.0
        } else {
            rounded
        }
    } else {
        clamped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn param(scale: &str) -> ParamType {
        ParamType {
            id: "p".into(),
            min: -2.0,
            max: 5.0,
            default: 1.0,
            scale: scale.into(),
        }
    }

    #[test]
    fn params_clamp_like_the_web() {
        assert_eq!(clamp_param(&param("linear"), f64::NAN), 1.0);
        assert_eq!(clamp_param(&param("linear"), 9.0), 5.0);
        assert_eq!(clamp_param(&param("linear"), -9.0), -2.0);
        assert_eq!(clamp_param(&param("linear"), 0.25), 0.25);
        assert_eq!(clamp_param(&param("choice"), 2.5), 3.0);
        assert_eq!(clamp_param(&param("choice"), -1.5), -1.0);
        assert_eq!(clamp_param(&param("choice"), -1.6), -2.0);
        assert_eq!(clamp_param(&param("choice"), 0.499_999_999_999_999_94), 0.0);
    }

    fn fixture() -> Project {
        oxidaw_project::load(include_str!("../tests/fixtures/parity/project.json")).unwrap()
    }

    #[test]
    fn the_fixture_lays_out_like_the_browser() {
        let layout = Layout::of(&fixture());
        // Three audio tracks and the instrument track each get a slot.
        assert_eq!(layout.slots.len(), 4);
        assert_eq!(layout.slots[0].gain, db_to_linear(-2.0) as f32);
        assert_eq!(layout.slots[0].pan, -0.4f32);
        assert_eq!(layout.slots[2].gain, 0.0, "muted track");

        let starts: Vec<_> = layout
            .clips
            .iter()
            .map(|c| (c.track_slot, c.start_frame, c.length_frames))
            .collect();
        assert_eq!(
            starts,
            [
                // Pluck 1 carries on 480 frames (10 ms) under Pluck 2.
                (0, 0, 24_480),
                // The hidden and muted clips play nothing.
                (0, 24_000, 24_000),
                // Beat 3.5: two beats at 120 bpm, then 1.5 at 150.
                (0, 76_800, 28_800),
                (1, 57_600, 26_000),
                // Beat 5.5: past the 96 bpm change at beat 5.
                (1, 120_600, 28_800),
                (2, 0, 20_000),
            ]
        );
        assert_eq!(layout.clips[0].fade_out_frames, 480);
        assert_eq!(layout.clips[1].fade_in_frames, 480);
        assert_eq!(layout.clips[1].source_offset_frames, 4_800);
        // The last note (beat 6, a beat long, at 96 bpm) ends the song.
        assert_eq!(layout.end_frame, 165_600);
        assert_eq!(layout.assets.len(), 2);

        // Keys is slot 3: its melody (6 notes) and the 18-note cluster, but
        // not the muted clip's note, sorted by start frame.
        assert_eq!(layout.notes.len(), 24);
        assert!(layout.notes.iter().all(|n| n.track_slot == 3));
        assert!(layout
            .notes
            .windows(2)
            .all(|w| w[0].start_frame <= w[1].start_frame));
        assert!(layout
            .notes
            .iter()
            .zip(0u32..)
            .all(|(n, id)| n.note_id == id));
        assert_eq!(
            layout.notes[0],
            NoteEntry {
                track_slot: 3,
                note_id: 0,
                pitch: 60,
                velocity: 0.8,
                start_frame: 0,
                length_frames: 24_000,
            }
        );
        // Beat 2.25 is a quarter into the 150 bpm stretch: 48 000 + 4 800.
        let cluster: Vec<_> = layout
            .notes
            .iter()
            .filter(|n| n.start_frame == 52_800)
            .collect();
        assert_eq!(cluster.len(), 18);
        assert!(cluster.iter().all(|n| n.length_frames == 38_400));
        assert!(layout.notes.iter().all(|n| n.pitch != 84), "muted clip");

        // Master first, then each track's chain; instances in order.
        let chains: Vec<_> = layout
            .effects
            .iter()
            .map(|e| (e.chain, e.position, e.instance_slot, e.epoch))
            .collect();
        assert_eq!(chains[..3], [(0, 0, 0, 1), (0, 1, 1, 2), (1, 0, 2, 3)]);
        assert_eq!(layout.effects.len(), 2 + 4 + 4);
        assert!(!layout.effects[9].enabled);
        // Limiter, reverb, delay and chorus need memory.
        let memory: Vec<_> = layout.effect_memory.iter().map(|m| m.len).collect();
        assert_eq!(memory, [5 * 72, 48_000, 2 * 96_480, 4_320]);
        // Unset parameters take their defaults.
        let limiter = catalog().get("limiter").unwrap();
        assert_eq!(layout.effects[0].params[..3], [3.0, -0.5, 60.0]);
        assert_eq!(limiter.params.len(), 3);
        assert_eq!(layout.effects[1].params[3], 100.0, "reverb width default");

        // Two tempo changes after the first segment.
        let tempo: Vec<_> = layout.tempo.iter().map(|t| t.start_frame).collect();
        assert_eq!(tempo, [0, 48_000, 105_600]);
    }

    #[test]
    fn solo_silences_the_other_tracks() {
        let mut project = fixture();
        project.tracks[1].soloed = true;
        let layout = Layout::of(&project);
        assert_eq!(layout.slots[0].gain, 0.0);
        assert_eq!(layout.slots[1].gain, 1.0);
    }

    #[test]
    fn gains_bottom_out_at_silence() {
        assert_eq!(clip_gain(-60.0), 0.0);
        assert_eq!(clip_gain(0.0), 1.0);
        assert!((db_to_linear(-6.0) - 0.501_187).abs() < 1e-6);
        assert_eq!(auto_crossfade_frames(44_100), 441);
        assert_eq!(auto_crossfade_frames(48_000), 480);
    }
}

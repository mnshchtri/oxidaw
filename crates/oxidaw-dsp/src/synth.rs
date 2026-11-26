//! A subtractive voice and a fixed pool of them (ADR-0019 §2): a PolyBLEP
//! oscillator through a resonant low-pass into an ADSR amplitude envelope.
//!
//! Everything here is allocation-free and panic-free, and deterministic: a
//! pool's output is a pure function of the notes it was given and the frame
//! each one starts, ends and is released at. Nothing reads a clock, a random
//! number or the block size, so the browser and the native render agree
//! bit for bit (the parity test hashes the result).
//!
//! The filter is a trapezoidal state-variable filter, not a [`biquad`]
//! (`crate::biquad`): a voice carries its own filter state, a pool of 16 per
//! track slot makes 1024 of them, and the biquad's `f64` coefficients and
//! state would put another ~100 KB in the engine image for no audible gain.
//! ADR-0019 §2 notes this.

use core::f32::consts::PI;

use crate::denormal::flush;

/// Voices per pool (one pool per track slot).
pub const VOICES: usize = 16;

/// Scale applied to every voice, so a handful of loud notes sum below
/// full scale.
const OUTPUT_GAIN: f32 = 0.25;

/// The oscillator shapes a voice can play.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Waveform {
    /// Band-limited sawtooth.
    #[default]
    Saw,
    /// Band-limited square (50% duty).
    Square,
}

/// A voice's fixed sound. 7b makes these published parameters; for 7a they
/// are constants so the piano roll plays something musical.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VoiceParams {
    /// Oscillator shape.
    pub waveform: Waveform,
    /// Attack time in seconds.
    pub attack: f32,
    /// Decay time in seconds, from full level down to `sustain`.
    pub decay: f32,
    /// Sustain level, `0.0..=1.0`.
    pub sustain: f32,
    /// Release time in seconds, from the level at note-off to silence.
    pub release: f32,
    /// Filter cutoff at 0 Hz of pitch; `cutoff_tracking` adds to it.
    pub cutoff_base: f32,
    /// Hz of cutoff added per Hz of the note's pitch (key tracking).
    pub cutoff_tracking: f32,
    /// Filter quality; 0.707 is flat, larger resonates.
    pub resonance: f32,
}

impl VoiceParams {
    /// A plucky saw lead.
    pub const DEFAULT: Self = Self {
        waveform: Waveform::Saw,
        attack: 0.005,
        decay: 0.15,
        sustain: 0.65,
        release: 0.2,
        cutoff_base: 1200.0,
        cutoff_tracking: 3.0,
        resonance: 1.2,
    };
}

impl Default for VoiceParams {
    fn default() -> Self {
        Self::DEFAULT
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    Idle,
    Attack,
    Decay,
    Sustain,
    Release,
}

#[derive(Debug, Clone, Copy)]
struct Voice {
    stage: Stage,
    /// Envelope level, `0.0..=1.0`.
    level: f32,
    /// Per-sample level change in the release stage, set at note-off.
    release_step: f32,
    /// Oscillator phase in cycles, `[0, 1)`.
    phase: f32,
    /// Phase increment per sample.
    inc: f32,
    /// Velocity times the output gain.
    amp: f32,
    /// The MIDI pitch it plays, so a live note-off can find it.
    pitch: u8,
    /// The timeline frame the note ends at (note-off). Allocation steals
    /// the voice with the earliest one.
    end_frame: u64,
    // Trapezoidal SVF: coefficients and the two integrator states.
    a1: f32,
    a2: f32,
    a3: f32,
    k: f32,
    ic1: f32,
    ic2: f32,
}

impl Voice {
    const IDLE: Self = Self {
        stage: Stage::Idle,
        level: 0.0,
        release_step: 0.0,
        phase: 0.0,
        inc: 0.0,
        amp: 0.0,
        pitch: 0,
        end_frame: 0,
        a1: 0.0,
        a2: 0.0,
        a3: 0.0,
        k: 1.0,
        ic1: 0.0,
        ic2: 0.0,
    };
}

/// A fixed pool of [`VOICES`] voices sharing one sound.
#[derive(Debug, Clone, Copy)]
pub struct VoicePool {
    voices: [Voice; VOICES],
    sample_rate: f32,
    params: VoiceParams,
}

impl VoicePool {
    /// An idle pool at `sample_rate` with the default sound.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        Self {
            voices: [Voice::IDLE; VOICES],
            sample_rate,
            params: VoiceParams::DEFAULT,
        }
    }

    /// Whether any voice is still sounding (including its release).
    #[must_use]
    pub fn is_active(&self) -> bool {
        self.voices.iter().any(|v| v.stage != Stage::Idle)
    }

    /// Starts a note. `end_frame` is the timeline frame its note-off falls
    /// on; it only orders voices for stealing (the caller releases the note
    /// with [`release_due`](Self::release_due)).
    ///
    /// Allocation is a pure function of the pool's state: the lowest-
    /// numbered idle voice, else the voice whose note ends earliest (the
    /// lowest-numbered among equals). Returns the voice index.
    pub fn note_on(&mut self, pitch: u8, velocity: f32, end_frame: u64) -> usize {
        let index = self.allocate();
        let freq = 440.0 * libm::powf(2.0, (f32::from(pitch.min(127)) - 69.0) / 12.0);
        let p = self.params;
        let cutoff = (p.cutoff_base + p.cutoff_tracking * freq)
            .min(0.45 * self.sample_rate)
            .max(20.0);
        let g = libm::tanf(PI * cutoff / self.sample_rate);
        let k = 1.0 / p.resonance.max(0.1);
        let a1 = 1.0 / (1.0 + g * (g + k));
        let velocity = if velocity.is_finite() {
            velocity.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let v = &mut self.voices[index];
        // A stolen voice keeps its level and filter state, so the steal
        // doesn't click; it restarts the oscillator, which is what makes
        // the result independent of what the voice played before.
        v.stage = Stage::Attack;
        v.phase = 0.0;
        v.inc = freq / self.sample_rate;
        v.amp = velocity * OUTPUT_GAIN;
        v.pitch = pitch.min(127);
        v.end_frame = end_frame;
        v.a1 = a1;
        v.a2 = g * a1;
        v.a3 = g * g * a1;
        v.k = k;
        index
    }

    fn allocate(&self) -> usize {
        if let Some(free) = self.voices.iter().position(|v| v.stage == Stage::Idle) {
            return free;
        }
        // `min_by_key` returns the first of equal keys: the lowest index.
        self.voices
            .iter()
            .enumerate()
            .min_by_key(|(_, v)| v.end_frame)
            .map_or(0, |(i, _)| i)
    }

    /// Releases every held voice whose note ends at or before `frame`.
    pub fn release_due(&mut self, frame: u64) {
        let release = self.params.release;
        let rate = self.sample_rate;
        for v in &mut self.voices {
            if matches!(v.stage, Stage::Attack | Stage::Decay | Stage::Sustain)
                && v.end_frame <= frame
            {
                Self::release(v, release, rate);
            }
        }
    }

    /// Releases every held voice playing `pitch` (a live note-off).
    pub fn release_pitch(&mut self, pitch: u8) {
        let release = self.params.release;
        let rate = self.sample_rate;
        for v in &mut self.voices {
            if v.pitch == pitch.min(127)
                && matches!(v.stage, Stage::Attack | Stage::Decay | Stage::Sustain)
            {
                Self::release(v, release, rate);
            }
        }
    }

    /// Releases every held voice now (a stop, a seek, a loop wrap).
    pub fn release_all(&mut self) {
        let release = self.params.release;
        let rate = self.sample_rate;
        for v in &mut self.voices {
            if matches!(v.stage, Stage::Attack | Stage::Decay | Stage::Sustain) {
                Self::release(v, release, rate);
            }
        }
    }

    fn release(v: &mut Voice, release_seconds: f32, sample_rate: f32) {
        let samples = (release_seconds * sample_rate).max(1.0);
        v.release_step = v.level / samples;
        v.stage = Stage::Release;
    }

    /// Silences every voice at once and clears their state.
    pub fn reset(&mut self) {
        self.voices = [Voice::IDLE; VOICES];
    }

    /// Renders one sample: the sum of every sounding voice.
    #[inline]
    pub fn next_sample(&mut self) -> f32 {
        let p = self.params;
        let step_attack = 1.0 / (p.attack * self.sample_rate).max(1.0);
        let step_decay = (1.0 - p.sustain) / (p.decay * self.sample_rate).max(1.0);
        let mut sum = 0.0;
        for v in &mut self.voices {
            if v.stage == Stage::Idle {
                continue;
            }
            match v.stage {
                Stage::Attack => {
                    v.level += step_attack;
                    if v.level >= 1.0 {
                        v.level = 1.0;
                        v.stage = Stage::Decay;
                    }
                }
                Stage::Decay => {
                    v.level -= step_decay;
                    if v.level <= p.sustain {
                        v.level = p.sustain;
                        v.stage = Stage::Sustain;
                    }
                }
                Stage::Release => {
                    v.level -= v.release_step;
                    if v.level <= 0.0 {
                        *v = Voice::IDLE;
                        continue;
                    }
                }
                Stage::Sustain | Stage::Idle => {}
            }

            let osc = oscillator(p.waveform, v.phase, v.inc);
            v.phase += v.inc;
            if v.phase >= 1.0 {
                v.phase -= 1.0;
            }

            // Trapezoidal SVF, low-pass tap.
            let v3 = osc - v.ic2;
            let v1 = v.a1 * v.ic1 + v.a2 * v3;
            let v2 = v.ic2 + v.a2 * v.ic1 + v.a3 * v3;
            v.ic1 = flush(2.0 * v1 - v.ic1);
            v.ic2 = flush(2.0 * v2 - v.ic2);

            sum += v2 * v.level * v.amp;
        }
        sum
    }
}

/// The band-limited oscillator sample at `phase` (cycles) with increment `dt`.
#[inline]
fn oscillator(waveform: Waveform, phase: f32, dt: f32) -> f32 {
    match waveform {
        Waveform::Saw => 2.0 * phase - 1.0 - poly_blep(phase, dt),
        Waveform::Square => {
            let naive = if phase < 0.5 { 1.0 } else { -1.0 };
            let mut shifted = phase + 0.5;
            if shifted >= 1.0 {
                shifted -= 1.0;
            }
            naive + poly_blep(phase, dt) - poly_blep(shifted, dt)
        }
    }
}

/// The polynomial band-limited step correction around a discontinuity at
/// phase 0 (and its mirror just before 1), `dt` wide.
#[inline]
fn poly_blep(phase: f32, dt: f32) -> f32 {
    if dt <= 0.0 {
        0.0
    } else if phase < dt {
        let t = phase / dt;
        t + t - t * t - 1.0
    } else if phase > 1.0 - dt {
        let t = (phase - 1.0) / dt;
        t * t + t + t + 1.0
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f32 = 48_000.0;

    fn render(pool: &mut VoicePool, frames: usize) -> Vec<f32> {
        (0..frames).map(|_| pool.next_sample()).collect()
    }

    #[test]
    fn an_idle_pool_is_silent() {
        let mut pool = VoicePool::new(RATE);
        assert!(!pool.is_active());
        assert!(render(&mut pool, 1000).iter().all(|&s| s == 0.0));
    }

    #[test]
    fn a_note_sounds_then_releases_to_silence() {
        let mut pool = VoicePool::new(RATE);
        pool.note_on(69, 1.0, 4_800);
        let held = render(&mut pool, 4_800);
        assert!(held.iter().any(|s| s.abs() > 0.01), "the note is audible");
        pool.release_due(4_800);
        // 0.2 s of release, then idle.
        let tail = render(&mut pool, 12_000);
        assert!(!pool.is_active());
        assert!(tail.iter().rev().take(100).all(|&s| s == 0.0));
        assert!(held
            .iter()
            .chain(&tail)
            .all(|s| s.is_finite() && s.abs() < 1.0));
    }

    #[test]
    fn release_waits_for_the_notes_end() {
        let mut pool = VoicePool::new(RATE);
        pool.note_on(60, 1.0, 1_000);
        pool.release_due(999);
        assert_eq!(pool.voices[0].stage, Stage::Attack);
        pool.release_due(1_000);
        assert_eq!(pool.voices[0].stage, Stage::Release);
    }

    #[test]
    fn velocity_scales_the_level() {
        let peak = |velocity| {
            let mut pool = VoicePool::new(RATE);
            pool.note_on(57, velocity, u64::MAX);
            render(&mut pool, 9_600)
                .iter()
                .fold(0.0f32, |m, s| m.max(s.abs()))
        };
        assert!(peak(1.0) > 1.8 * peak(0.5));
        assert_eq!(peak(0.0), 0.0);
    }

    #[test]
    fn allocation_takes_the_lowest_free_voice() {
        let mut pool = VoicePool::new(RATE);
        for expected in 0..VOICES {
            assert_eq!(pool.note_on(60, 1.0, 10_000 + expected as u64), expected);
        }
    }

    #[test]
    fn a_full_pool_steals_the_voice_ending_earliest() {
        let mut pool = VoicePool::new(RATE);
        for i in 0..VOICES {
            // Voice 5 ends first; voices 6 and 7 tie for second.
            let end = match i {
                5 => 1_000,
                6 | 7 => 2_000,
                _ => 9_000,
            };
            pool.note_on(60, 1.0, end);
        }
        assert_eq!(pool.note_on(64, 1.0, 20_000), 5);
        // Now 6 and 7 tie: the lowest index goes.
        assert_eq!(pool.note_on(64, 1.0, 20_000), 6);
        assert_eq!(pool.note_on(64, 1.0, 20_000), 7);
    }

    #[test]
    fn identical_note_streams_render_identically() {
        let run = || {
            let mut pool = VoicePool::new(RATE);
            let mut out = Vec::new();
            for frame in 0..20_000u64 {
                if frame % 700 == 0 {
                    pool.note_on(48 + (frame / 700 % 24) as u8, 0.8, frame + 3_000);
                }
                pool.release_due(frame);
                out.push(pool.next_sample());
            }
            out
        };
        assert_eq!(run(), run());
    }

    #[test]
    fn saw_and_square_stay_bounded_across_the_range() {
        for waveform in [Waveform::Saw, Waveform::Square] {
            for pitch in [0u8, 36, 69, 100, 127] {
                let mut pool = VoicePool::new(RATE);
                pool.params.waveform = waveform;
                pool.note_on(pitch, 1.0, u64::MAX);
                let out = render(&mut pool, 20_000);
                assert!(out.iter().all(|s| s.is_finite() && s.abs() < 1.0));
            }
        }
    }

    #[test]
    fn release_all_lets_everything_ring_out() {
        let mut pool = VoicePool::new(RATE);
        for p in 60..64 {
            pool.note_on(p, 1.0, u64::MAX);
        }
        render(&mut pool, 2_000);
        pool.release_all();
        render(&mut pool, 20_000);
        assert!(!pool.is_active());
    }

    #[test]
    fn a_live_note_holds_until_its_pitch_is_released() {
        let mut pool = VoicePool::new(48_000.0);
        pool.note_on(60, 1.0, u64::MAX);
        pool.note_on(64, 1.0, u64::MAX);
        for _ in 0..4_800 {
            pool.next_sample();
        }
        pool.release_due(1_000_000);
        assert!(pool.is_active(), "a live note has no end frame");
        pool.release_pitch(60);
        pool.release_pitch(99); // no such voice: ignored.
        for _ in 0..96_000 {
            pool.next_sample();
        }
        // C4 has rung out, E4 is still held.
        assert_eq!(
            pool.voices
                .iter()
                .filter(|v| v.stage == Stage::Sustain)
                .count(),
            1
        );
        pool.release_pitch(64);
        for _ in 0..96_000 {
            pool.next_sample();
        }
        assert!(!pool.is_active());
    }
}

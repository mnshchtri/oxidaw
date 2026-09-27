//! The metronome (`docs/adr/0014-recording-timing.md`): a synthesised
//! click on every entry of the click grid the page publishes, plus the
//! count-in that plays before a take with the playhead held.
//!
//! The click is a decaying sine burst, 1.5 kHz on a bar's first beat and
//! 1 kHz otherwise, about 30 ms long. It needs no sample memory and sounds
//! the same at every sample rate. It's added to the master bus after the
//! master chain, so effects don't colour it, and it's never captured
//! (capture reads the input).

use oxidaw_dsp::smoothing::OnePoleSmoother;

use crate::engine::SMOOTHING_TIME_CONSTANT_MS;

/// Frequency of a bar's first click.
const ACCENT_HZ: f32 = 1500.0;
/// Frequency of every other click.
const BEAT_HZ: f32 = 1000.0;
/// How long a click lasts.
const CLICK_MS: f32 = 30.0;
/// Envelope time constant: by `CLICK_MS` the click is down ~43 dB, so
/// cutting it off there is inaudible.
const DECAY_MS: f32 = 6.0;
/// Default linear gain (-6 dB) until the page sends `CMD_METRONOME_GAIN`.
pub const DEFAULT_CLICK_GAIN: f32 = 0.5;

/// Where the next click comes from while clicking.
#[derive(Clone, Copy)]
pub enum ClickSource {
    /// No clicks; a click already sounding still decays.
    Silent,
    /// The published click grid, at timeline frames.
    Grid,
    /// A count-in of `total` frames: clicks every `period` frames, counted
    /// back from its end so the last one lands a period before the
    /// playhead; every `clicks_per_bar`-th from the end is accented.
    CountIn {
        /// Length of the count-in, in frames.
        total: u64,
        /// Frames between clicks.
        period: f64,
        /// Clicks per bar, for the accent.
        clicks_per_bar: u16,
    },
}

impl ClickSource {
    /// The first count-in click at or after position `at` (frames into
    /// the count-in): its position and whether it's accented. `None` for
    /// the other sources, and once the count-in's clicks are over.
    #[must_use]
    pub fn next_count_in_click(self, at: u64) -> Option<(u64, bool)> {
        let Self::CountIn {
            total,
            period,
            clicks_per_bar,
        } = self
        else {
            return None;
        };
        // Click m (from the end) sits at `total - round(m × period)`, for
        // m ≥ 1. The first one at or after `at` has the largest such m.
        let before_end = |m: u64| libm::round(m as f64 * period) as u64;
        let mut m = libm::floor(total.checked_sub(at)? as f64 / period) as u64;
        while m > 0 && before_end(m) > total - at {
            m -= 1;
        }
        if m == 0 {
            return None;
        }
        let accent = clicks_per_bar > 0 && m.is_multiple_of(u64::from(clicks_per_bar));
        Some((total - before_end(m), accent))
    }
}

/// The click oscillator and its gain.
pub struct Metronome {
    /// Whether the grid clicks while the transport runs (`CMD_METRONOME`).
    pub enabled: bool,
    gain: OnePoleSmoother,
    sample_rate: f32,
    /// Frames of the current click still to play; 0 when silent.
    remaining: u32,
    phase: f32,
    step: f32,
    envelope: f32,
    decay: f32,
}

impl Metronome {
    /// A silent, disabled metronome at the default gain.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        let mut gain =
            OnePoleSmoother::new(sample_rate, SMOOTHING_TIME_CONSTANT_MS, DEFAULT_CLICK_GAIN);
        gain.snap_to(DEFAULT_CLICK_GAIN);
        Self {
            enabled: false,
            gain,
            sample_rate,
            remaining: 0,
            phase: 0.0,
            step: 0.0,
            envelope: 0.0,
            decay: libm::expf(-1000.0 / (DECAY_MS * sample_rate)),
        }
    }

    /// `CMD_METRONOME_GAIN`: linear, clamped to `[0, 1]`; NaN is ignored.
    pub fn set_gain(&mut self, gain: f32) {
        if !gain.is_nan() {
            self.gain.set_target(gain.clamp(0.0, 1.0));
        }
    }

    /// `CMD_SETTLE`: the gain jumps to its target.
    pub fn settle(&mut self) {
        self.gain.snap_to(self.gain.target());
    }

    /// Follows [`crate::Engine::set_sample_rate`].
    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        self.sample_rate = sample_rate;
        self.gain
            .set_time_constant(sample_rate, SMOOTHING_TIME_CONSTANT_MS);
        self.decay = libm::expf(-1000.0 / (DECAY_MS * sample_rate));
    }

    /// Starts a click. One click at a time: a new one replaces the last,
    /// which has long decayed at any musical tempo.
    fn trigger(&mut self, accent: bool) {
        let hz = if accent { ACCENT_HZ } else { BEAT_HZ };
        self.remaining = (CLICK_MS * self.sample_rate / 1000.0) as u32;
        // Phase 0 of a sine starts at zero: no step at the click's start.
        self.phase = 0.0;
        self.step = core::f32::consts::TAU * hz / self.sample_rate;
        self.envelope = 1.0;
    }

    /// Adds clicks into `out` (interleaved stereo, one chunk). `next(p)`
    /// returns the first click at or after position `p`, where the chunk
    /// covers positions `from..from + frames`; `None` means no more.
    pub fn render(
        &mut self,
        out: &mut [f32],
        from: u64,
        mut next: impl FnMut(u64) -> Option<(u64, bool)>,
    ) {
        let frames = out.len() / 2;
        let end = from + frames as u64;
        // Bounded: each pass either triggers a click past the last one or
        // leaves the loop, and the clicks are ≥ 64 frames apart.
        let mut pending = next(from).filter(|&(at, _)| at < end);
        for (i, frame) in out.as_chunks_mut::<2>().0.iter_mut().enumerate() {
            let position = from + i as u64;
            if let Some((at, accent)) = pending {
                if at == position {
                    self.trigger(accent);
                    pending = next(position + 1).filter(|&(at, _)| at < end);
                }
            }
            let gain = self.gain.advance();
            if self.remaining > 0 {
                let sample = libm::sinf(self.phase) * self.envelope * gain;
                frame[0] += sample;
                frame[1] += sample;
                self.phase += self.step;
                if self.phase >= core::f32::consts::TAU {
                    self.phase -= core::f32::consts::TAU;
                }
                self.envelope *= self.decay;
                self.remaining -= 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn count_in_clicks_count_back_from_the_end() {
        // One 4/4 bar of 100 frames per click: clicks at 0, 100, 200, 300;
        // the song's own downbeat is at 400, not part of the count-in.
        let source = ClickSource::CountIn {
            total: 400,
            period: 100.0,
            clicks_per_bar: 4,
        };
        assert_eq!(source.next_count_in_click(0), Some((0, true)));
        assert_eq!(source.next_count_in_click(1), Some((100, false)));
        assert_eq!(source.next_count_in_click(300), Some((300, false)));
        assert_eq!(source.next_count_in_click(301), None);
        assert_eq!(source.next_count_in_click(400), None);
        assert_eq!(ClickSource::Grid.next_count_in_click(0), None);
    }

    #[test]
    fn a_click_starts_on_its_frame_and_decays() {
        let mut metronome = Metronome::new(48_000.0);
        let mut out = [0.0f32; 256];
        metronome.render(&mut out, 1000, |p| (p <= 1010).then_some((1010, true)));
        // Silent before frame 1010, zero at it (sine phase 0), sound after.
        assert!(out[..20].iter().all(|&s| s == 0.0));
        assert_eq!(out[20], 0.0);
        assert!(out[24].abs() > 0.1);
        let early = out[22..60].iter().fold(0.0f32, |m, s| m.max(s.abs()));
        let mut tail = [0.0f32; 256];
        for _ in 0..8 {
            tail.fill(0.0);
            metronome.render(&mut tail, 0, |_| None);
        }
        let late = tail.iter().fold(0.0f32, |m, s| m.max(s.abs()));
        assert!(late < early * 0.2, "{late} vs {early}");
    }
}

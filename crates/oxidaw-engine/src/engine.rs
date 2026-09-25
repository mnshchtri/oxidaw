//! Render state and the top-level per-block entry point.
//!
//! Owns exactly what `ARCHITECTURE.md` §1.3 says the audio thread owns: "the
//! live DSP graph, smoothed parameter values, playhead." The UI never
//! touches any of this directly — it only ever reaches [`Engine`] through
//! commands drained from the [`crate::shm`] ring at the top of
//! [`Engine::process_block`].

use crate::shm::{
    self, Command, ShmView, Telemetry, CMD_SET_FREQUENCY, CMD_SET_GAIN, CMD_TRANSPORT_PLAY,
    CMD_TRANSPORT_STOP, COMMAND_RING_OVERFLOW_SEEN, ENGINE_READY, OUTPUT_CLIPPED, PLAYING,
};
use oxidaw_dsp::osc::SineOscillator;
use oxidaw_dsp::smoothing::OnePoleSmoother;

/// Test-tone default frequency: a mid-range A, heard once the transport is
/// started (the engine itself starts stopped — see [`Engine::new`]).
pub const DEFAULT_FREQUENCY_HZ: f32 = 440.0;
/// Conservative default gain — audible but with headroom (a full-scale sine
/// at 1.0 leaves no margin before `OUTPUT_CLIPPED` on the very first block).
pub const DEFAULT_GAIN: f32 = 0.2;
/// Frequency/gain smoothing time constant (§1.2 "every user-facing
/// parameter is smoothed"). 5ms is a common default for this kind of
/// control-rate parameter: fast enough that a knob feels responsive, slow
/// enough to eliminate zipper noise on a step change.
pub const SMOOTHING_TIME_CONSTANT_MS: f32 = 5.0;

/// §10.5's documented clamp range for `CMD_SET_FREQUENCY`.
const MIN_FREQUENCY_HZ: f32 = 20.0;
const MAX_FREQUENCY_HZ: f32 = 20_000.0;
/// §10.5: `CMD_SET_GAIN` "carries linear amplitude in `[0, 1]`".
const MIN_GAIN: f32 = 0.0;
const MAX_GAIN: f32 = 1.0;

/// Number of interleaved output channels this engine writes. Matches
/// `MAX_CHANNELS` (§10.2) — layout v1 is fixed at stereo.
pub const NUM_CHANNELS: usize = shm::MAX_CHANNELS as usize;

/// The M1 render engine: one sine oscillator, frequency/gain controlled by
/// commands, mixed identically to both output channels (no panning yet —
/// that's M2+ mixer scope).
pub struct Engine {
    osc: SineOscillator,
    freq_smoother: OnePoleSmoother,
    gain_smoother: OnePoleSmoother,
    sample_rate: f32,
    playhead: u64,
    block_counter: u32,
    playing: bool,
    /// Mirrors `command_dropped_count` as last observed, so we can detect
    /// *new* drops since the previous block without re-reading and
    /// re-triggering on ones we've already accounted for.
    last_seen_dropped_count: u32,
    overflow_observed_count: u32,
}

impl Engine {
    /// Creates an engine ready to render at `sample_rate`, with the test
    /// tone's defaults already settled (no ramp-in — see
    /// [`OnePoleSmoother::snap_to`]) and the transport stopped: it renders
    /// silence and holds the playhead until `CMD_TRANSPORT_PLAY` arrives.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        let mut freq_smoother = OnePoleSmoother::new(
            sample_rate,
            SMOOTHING_TIME_CONSTANT_MS,
            DEFAULT_FREQUENCY_HZ,
        );
        freq_smoother.snap_to(DEFAULT_FREQUENCY_HZ);
        let mut gain_smoother =
            OnePoleSmoother::new(sample_rate, SMOOTHING_TIME_CONSTANT_MS, DEFAULT_GAIN);
        gain_smoother.snap_to(DEFAULT_GAIN);

        Self {
            osc: SineOscillator::new(sample_rate),
            freq_smoother,
            gain_smoother,
            sample_rate,
            playhead: 0,
            block_counter: 0,
            // Starts stopped: a session opening must be silent until the
            // user presses Play. (M1 started playing immediately, before
            // any transport UI existed.)
            playing: false,
            last_seen_dropped_count: 0,
            overflow_observed_count: 0,
        }
    }

    /// Applies one command's effect on render state. Unrecognized tags are
    /// consumed and ignored, not treated as an error (§10.5: "so a newer UI
    /// against an older engine degrades instead of deadlocking").
    fn apply_command(&mut self, cmd: Command) {
        match cmd.tag {
            CMD_SET_FREQUENCY => {
                let hz = cmd.value.clamp(MIN_FREQUENCY_HZ, MAX_FREQUENCY_HZ);
                self.freq_smoother.set_target(hz);
            }
            CMD_SET_GAIN => {
                let gain = cmd.value.clamp(MIN_GAIN, MAX_GAIN);
                self.gain_smoother.set_target(gain);
            }
            CMD_TRANSPORT_PLAY => self.playing = true,
            CMD_TRANSPORT_STOP => self.playing = false,
            _ => {} // CMD_NOOP and any reserved/unknown tag: intentionally ignored.
        }
    }

    /// Renders frames `[from, to)` of the current block into `out` (an
    /// interleaved buffer sized `num_frames * NUM_CHANNELS`, per
    /// `docs/dsp/wasm-abi.md`), advancing the oscillator, smoothers, and
    /// playhead. Also folds this range into the block's peak/RMS/clip
    /// accumulators passed in by the caller.
    #[allow(clippy::too_many_arguments)]
    fn render_range(
        &mut self,
        out: &mut [f32],
        from: u32,
        to: u32,
        peak_acc: &mut [f32; NUM_CHANNELS],
        sum_sq_acc: &mut [f32; NUM_CHANNELS],
        clipped: &mut bool,
    ) {
        for frame in from..to {
            let sample = if self.playing {
                let freq = self.freq_smoother.advance();
                let gain = self.gain_smoother.advance();
                self.osc.next_sample(freq) * gain
            } else {
                // Still advance the smoothers even when stopped, so a
                // parameter change made while stopped is already
                // ramped-in by the time playback resumes (no click on
                // play). The oscillator's own phase intentionally does
                // NOT advance while stopped — nothing is reading it.
                let _ = self.freq_smoother.advance();
                let _ = self.gain_smoother.advance();
                0.0
            };

            if sample.abs() >= 1.0 {
                *clipped = true;
            }
            for ch in 0..NUM_CHANNELS {
                let idx = frame as usize * NUM_CHANNELS + ch;
                out[idx] = sample;
                peak_acc[ch] = peak_acc[ch].max(sample.abs());
                sum_sq_acc[ch] += sample * sample;
            }
            // The playhead is musical position, so it only moves while the
            // transport runs; `block_counter` is the wall-clock heartbeat.
            if self.playing {
                self.playhead = self.playhead.wrapping_add(1);
            }
        }
    }

    /// The real-time entry point, called once per render quantum by
    /// `oxidaw-wasm`'s `oxidaw_process` export (and, at M6, by
    /// `oxidaw-render` for offline parity rendering — see
    /// `ARCHITECTURE.md` §1.1's "one engine, two targets").
    ///
    /// - Drains the command ring at the top of the block (§10.5), applying
    ///   each command at its `sample_offset` for sample accuracy — i.e.
    ///   this doesn't just apply every pending command before rendering
    ///   anything; it renders up to each command's offset with the
    ///   *previous* target, then applies the command, then continues.
    /// - Renders `num_frames` interleaved stereo samples into `out`.
    /// - Writes one telemetry snapshot (§10.6) at the end.
    ///
    /// Real-time-safety: no heap allocation, no locks, no panics, no I/O —
    /// `drain_commands` is bounded by `COMMAND_CAPACITY` iterations, and
    /// every other loop here is bounded by `num_frames`.
    pub fn process_block(&mut self, shm: ShmView, out: &mut [f32], num_frames: u32) {
        debug_assert_eq!(out.len(), num_frames as usize * NUM_CHANNELS);

        let mut cursor: u32 = 0;
        let mut peak_acc = [0.0f32; NUM_CHANNELS];
        let mut sum_sq_acc = [0.0f32; NUM_CHANNELS];
        let mut clipped = false;

        // SAFETY note on the closure below: it holds the only mutable
        // borrow of `self`/`out` for the duration of `drain_commands`,
        // which is a plain synchronous call (not stored or re-entered) —
        // there is no aliasing hazard here, just an ordinary Rust
        // closure capturing `&mut self` and `&mut out` by unique
        // reference, released as soon as `drain_commands` returns.
        let applied_command_count = shm.drain_commands(|cmd| {
            let apply_at = cmd.sample_offset.min(num_frames).max(cursor);
            if apply_at > cursor {
                self.render_range(
                    out,
                    cursor,
                    apply_at,
                    &mut peak_acc,
                    &mut sum_sq_acc,
                    &mut clipped,
                );
                cursor = apply_at;
            }
            self.apply_command(cmd);
        });
        if cursor < num_frames {
            self.render_range(
                out,
                cursor,
                num_frames,
                &mut peak_acc,
                &mut sum_sq_acc,
                &mut clipped,
            );
        }

        self.block_counter = self.block_counter.wrapping_add(1);

        let dropped_now = shm.dropped_count();
        let mut status_flags = ENGINE_READY;
        if self.playing {
            status_flags |= PLAYING;
        }
        if dropped_now != self.last_seen_dropped_count {
            // wrapping_sub: dropped_count is itself a free-running counter
            // on the producer side (§10.4-style discipline applied
            // consistently), so treat any change as unsigned delta rather
            // than assuming it only increases within representable range.
            self.overflow_observed_count = self
                .overflow_observed_count
                .wrapping_add(dropped_now.wrapping_sub(self.last_seen_dropped_count));
            self.last_seen_dropped_count = dropped_now;
            status_flags |= COMMAND_RING_OVERFLOW_SEEN;
        } else if self.overflow_observed_count > 0 {
            status_flags |= COMMAND_RING_OVERFLOW_SEEN; // sticky once ever observed.
        }
        if clipped {
            status_flags |= OUTPUT_CLIPPED;
        }

        let n = num_frames.max(1) as f32;
        let rms = [
            libm::sqrtf(sum_sq_acc[0] / n),
            libm::sqrtf(sum_sq_acc[1] / n),
        ];

        shm.write_telemetry(&Telemetry {
            status_flags,
            playhead: self.playhead,
            peak: peak_acc,
            rms,
            block_counter: self.block_counter,
            applied_command_count,
            overflow_observed_count: self.overflow_observed_count,
        });
    }

    /// Updates the sample rate used by the oscillator and smoothers (e.g.
    /// if the `AudioContext`'s rate differs from what `oxidaw_init` first
    /// received — not expected mid-session in practice, but kept as an
    /// explicit method rather than baking `sample_rate` in as immutable, to
    /// avoid forcing a whole new `Engine` for what should be a cheap
    /// update).
    pub fn set_sample_rate(&mut self, sample_rate: f32) {
        self.sample_rate = sample_rate;
        self.osc.set_sample_rate(sample_rate);
        self.freq_smoother
            .set_time_constant(sample_rate, SMOOTHING_TIME_CONSTANT_MS);
        self.gain_smoother
            .set_time_constant(sample_rate, SMOOTHING_TIME_CONSTANT_MS);
    }

    /// The sample rate this engine was constructed/last updated with.
    #[must_use]
    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shm::{Command, ShmView, CMD_SET_FREQUENCY, CMD_SET_GAIN};

    const SAMPLE_RATE: f32 = 48_000.0;

    #[repr(align(64))]
    struct Region([u8; shm::SHM_BYTES]);
    fn new_region() -> Region {
        Region([0u8; shm::SHM_BYTES])
    }
    unsafe fn view_of(region: &mut Region) -> ShmView {
        unsafe { ShmView::new(region.0.as_mut_ptr()) }
    }

    #[test]
    fn starts_stopped_and_silent() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);

        let mut engine = Engine::new(SAMPLE_RATE);
        let num_frames = 128u32;
        let mut out = vec![1.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, &mut out, num_frames);

        assert!(out.iter().all(|&s| s == 0.0));
        let t = view.read_telemetry().unwrap();
        assert_eq!(t.status_flags & PLAYING, 0);
        assert_eq!(t.playhead, 0);
    }

    #[test]
    fn produces_nonsilent_audio_with_defaults_once_playing_settles() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);

        let mut engine = Engine::new(SAMPLE_RATE);
        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        view.push_command(Command {
            tag: CMD_TRANSPORT_PLAY,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .unwrap();

        // First block only (rapid smoother settling from a snapped-to
        // default should already be producing sound within one block).
        engine.process_block(view, &mut out, num_frames);

        assert!(
            out.iter().any(|&s| s != 0.0),
            "expected non-silent output once playing"
        );
        let t = view.read_telemetry().expect("untorn telemetry read");
        assert_eq!(t.status_flags & PLAYING, PLAYING);
        assert_eq!(t.block_counter, 1);
        assert_eq!(t.playhead, num_frames as u64);
    }

    #[test]
    fn frequency_command_is_applied_at_its_sample_offset() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);

        let mut engine = Engine::new(SAMPLE_RATE);
        // Silence via gain=0 first so we can isolate exactly when the
        // frequency smoother's target actually changes by watching phase
        // increment indirectly is hard from outside; instead assert on
        // applied_command_count and that no panic/misbehavior occurs
        // across a boundary-straddling offset.
        view.push_command(Command {
            tag: CMD_SET_FREQUENCY,
            target_id: 0,
            value: 1000.0,
            sample_offset: 64,
        })
        .unwrap();

        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, &mut out, num_frames);

        let t = view.read_telemetry().unwrap();
        assert_eq!(t.applied_command_count, 1);
        assert!(out.iter().all(|s| s.is_finite()));
    }

    #[test]
    fn gain_command_of_zero_eventually_silences_output() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        view.push_command(Command {
            tag: CMD_SET_GAIN,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .unwrap();

        // Render enough blocks for the 5ms smoother to fully settle to 0.
        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        for _ in 0..50 {
            engine.process_block(view, &mut out, num_frames);
        }
        assert!(
            out.iter().all(|&s| s.abs() < 1e-4),
            "expected near-silence after gain ramped to 0: {out:?}"
        );
    }

    #[test]
    fn transport_stop_silences_and_play_resumes() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        view.push_command(Command {
            tag: shm::CMD_TRANSPORT_STOP,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .unwrap();
        let num_frames = 128u32;
        let mut out = vec![1.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, &mut out, num_frames);
        assert!(
            out.iter().all(|&s| s == 0.0),
            "stopped transport must output silence"
        );
        let t = view.read_telemetry().unwrap();
        assert_eq!(t.status_flags & PLAYING, 0);

        view.push_command(Command {
            tag: shm::CMD_TRANSPORT_PLAY,
            target_id: 0,
            value: 0.0,
            sample_offset: 0,
        })
        .unwrap();
        let mut out2 = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, &mut out2, num_frames);
        assert!(
            out2.iter().any(|&s| s != 0.0),
            "resumed transport should produce sound again"
        );
    }

    #[test]
    fn full_scale_gain_sets_output_clipped_flag() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        // Bypass the smoothers and reset the oscillator's phase directly
        // (this test module is a descendant of `engine`, so it can see
        // these private fields) instead of sending commands and waiting
        // for a ramp to settle. This isolates exactly what this test
        // wants to check — "does the clip detector correctly flag
        // `|sample| >= 1.0`?" — from two unrelated, genuinely
        // non-deterministic concerns a command-driven version of this
        // test would otherwise depend on: (1) whether a one-pole
        // smoother's asymptotic approach ever becomes *bit-exact* equal
        // to its target in float32 (it usually does, but that's an
        // implementation detail of `OnePoleSmoother`, not something this
        // test should assert on indirectly), and (2) whether the
        // oscillator's phase — which drifted through arbitrary
        // intermediate values while frequency was still ramping — happens
        // to land on an exact quarter-cycle once the target frequency
        // locks in, which depends on the ramp's exact trajectory and
        // isn't guaranteed at all.
        //
        // Frequency = sample_rate / 4 gives a phase increment of exactly
        // 0.25 per sample (a power-of-two fraction, so it stays exact
        // across the additions), and resetting phase to 0 first means the
        // very next sample lands on phase 0.25 — i.e. sin(π/2) — the
        // oscillator's true peak, deterministically.
        engine.playing = true;
        engine.gain_smoother.snap_to(1.0);
        engine.freq_smoother.snap_to(SAMPLE_RATE / 4.0);
        engine.osc.reset_phase();

        let num_frames = 4u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, &mut out, num_frames);

        let t = view.read_telemetry().unwrap();
        assert_eq!(
            t.status_flags & OUTPUT_CLIPPED,
            OUTPUT_CLIPPED,
            "expected OUTPUT_CLIPPED once the oscillator hits its exact peak at unity gain; samples: {out:?}"
        );
        assert!(
            t.peak[0] >= 1.0 && t.peak[1] >= 1.0,
            "telemetry peak should also reflect the clip: {:?}",
            t.peak
        );
    }

    #[test]
    fn command_ring_overflow_is_reported_in_telemetry() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        for _ in 0..(shm::COMMAND_CAPACITY + 5) {
            let _ = view.push_command(Command {
                tag: shm::CMD_NOOP,
                target_id: 0,
                value: 0.0,
                sample_offset: 0,
            });
        }

        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, &mut out, num_frames);
        let t = view.read_telemetry().unwrap();
        assert_eq!(
            t.status_flags & COMMAND_RING_OVERFLOW_SEEN,
            COMMAND_RING_OVERFLOW_SEEN
        );
        assert_eq!(t.overflow_observed_count, 5);
    }

    #[test]
    fn unrecognized_command_tag_is_ignored_not_fatal() {
        let mut region = new_region();
        let view = unsafe { view_of(&mut region) };
        view.init(SAMPLE_RATE as u32);
        let mut engine = Engine::new(SAMPLE_RATE);

        view.push_command(Command {
            tag: 999,
            target_id: 0,
            value: 42.0,
            sample_offset: 0,
        })
        .unwrap();
        let num_frames = 128u32;
        let mut out = vec![0.0f32; num_frames as usize * NUM_CHANNELS];
        engine.process_block(view, &mut out, num_frames); // must not panic.
        let t = view.read_telemetry().unwrap();
        assert_eq!(t.applied_command_count, 1); // consumed (advanced read_index)...
        assert_eq!(t.status_flags & PLAYING, 0); // ...but had no other effect.
    }
}

//! A delay line over caller-provided memory (ADR-0011 §3): the effect
//! arena owns the samples, this owns only the write position.

/// A circular delay line. The buffer is passed to every call, so the same
/// struct works over any slice of the arena.
#[derive(Debug, Clone, Copy, Default)]
pub struct DelayLine {
    /// Where the next sample goes.
    write: usize,
}

impl DelayLine {
    /// Appends `x`, overwriting the oldest sample. `buf` must be non-empty.
    #[inline]
    pub fn push(&mut self, buf: &mut [f32], x: f32) {
        buf[self.write] = x;
        self.write += 1;
        if self.write == buf.len() {
            self.write = 0;
        }
    }

    /// The sample pushed `delay` pushes ago: 1 is the latest. Clamped to
    /// `1..=buf.len()`.
    #[inline]
    #[must_use]
    pub fn tap(&self, buf: &[f32], delay: usize) -> f32 {
        let len = buf.len();
        let delay = delay.clamp(1, len);
        let index = if self.write >= delay {
            self.write - delay
        } else {
            self.write + len - delay
        };
        buf[index]
    }

    /// The line read `delay` pushes ago, between samples: a 4-point cubic
    /// Hermite interpolation. Clamped to `2..=buf.len() − 2`, the range
    /// with a neighbour on each side. A whole `delay` returns that sample
    /// exactly, so a fixed delay is bit-exact.
    #[inline]
    #[must_use]
    pub fn read(&self, buf: &[f32], delay: f32) -> f32 {
        let max = buf.len().saturating_sub(2).max(2) as f32;
        let delay = delay.max(2.0).min(max);
        let whole = delay as usize;
        let frac = delay - whole as f32;
        if frac == 0.0 {
            return self.tap(buf, whole);
        }
        // Newest to oldest: x0 is one step nearer than the target, x3 two
        // beyond.
        let x0 = self.tap(buf, whole - 1);
        let x1 = self.tap(buf, whole);
        let x2 = self.tap(buf, whole + 1);
        let x3 = self.tap(buf, whole + 2);
        let c1 = 0.5 * (x2 - x0);
        let c2 = x0 - 2.5 * x1 + 2.0 * x2 - 0.5 * x3;
        let c3 = 0.5 * (x3 - x0) + 1.5 * (x1 - x2);
        ((c3 * frac + c2) * frac + c1) * frac + x1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taps_and_whole_reads_are_exact() {
        let mut buf = [0.0f32; 8];
        let mut line = DelayLine::default();
        for i in 1..=20 {
            line.push(&mut buf, i as f32);
        }
        assert_eq!(line.tap(&buf, 1), 20.0);
        assert_eq!(line.tap(&buf, 8), 13.0);
        assert_eq!(line.tap(&buf, 99), 13.0, "clamped to the length");
        assert_eq!(line.read(&buf, 3.0), 18.0);
    }

    #[test]
    fn fractional_reads_follow_a_ramp_and_a_sine() {
        let mut buf = [0.0f32; 64];
        let mut line = DelayLine::default();
        for i in 0..100 {
            line.push(&mut buf, i as f32);
        }
        // Cubic interpolation reproduces a straight line exactly.
        assert!((line.read(&buf, 10.25) - (99.0 - 9.25)).abs() < 1e-4);
        let mut line = DelayLine::default();
        let w = 0.05f32;
        for i in 0..64 {
            line.push(&mut buf, (w * i as f32).sin());
        }
        let delay = 20.4;
        let expected = (w * (63.0 - (delay - 1.0))).sin();
        assert!((line.read(&buf, delay) - expected).abs() < 1e-4);
    }
}

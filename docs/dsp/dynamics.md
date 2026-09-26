# Dynamics: compressor, gate, limiter

Implementation: `crates/oxidaw-dsp/src/envelope.rs` and
`crates/oxidaw-dsp/src/effects/{compressor,gate,limiter}.rs`. Design
decisions are in [ADR-0011](../adr/0011-effects.md) §1 and its 3b
amendments; this note covers the math and why each choice was made.

All three are stereo-linked: one detector reads both channels (the larger
`|x|`, or the mean of `x²`) and one gain applies to both. Unlinked
channels would move the stereo image whenever one side is louder.

## Envelope followers

`envelope::Follower` is a one-pole lowpass whose pole depends on the
direction:

```
pole = attack   if x > y[n−1]
       release  otherwise
y[n] = x + pole · (y[n−1] − x)
pole(t) = exp(−1 / (t · Fs))        t in seconds; 0 s gives 0 (jump)
```

After one time constant `t` a step has covered `1 − 1/e` ≈ 63 % of the way.
That's the convention of most analog compressors and of the literature;
some plugins quote the time to 90 % or to 10 dB instead, which reads
2.3× longer for the same setting.

Fed `|x|` it's a peak follower, fed `x²` and square-rooted an RMS one. The
state goes through `flush` (ADR-0011 §5), since a release into silence is
exactly the decay that ends in subnormals.

## Compressor

A feed-forward design with the gain computed in dB and smoothed there
("log-domain, smooth branching" in Giannoulis, Massberg and Reiss,
*Digital Dynamic Range Compressor Design — A Tutorial and Analysis*, JAES
2012):

```
level     = max(|L|, |R|)                        peak detector
          | sqrt(follower(½(L² + R²), 10 ms))    RMS detector
target    = −static(20·log10(level))             reduction in dB, ≥ 0
reduction = follower(target, attack, release)    rising = attack
gain      = 10^((makeup − reduction) / 20)
out       = dry + mix · (dry · gain − dry)
```

Smoothing the *reduction* rather than the level means the attack and
release are the times the gain moves in, whatever the detector, and a peak
detector needs no smoothing of its own: its ripple is filtered by the
attack.

### Static curve

With threshold `T`, ratio `R` and knee width `W` (all dB), for an input
level `x`:

```
static(x) = 0                                if 2(x − T) ≤ −W
          = (1/R − 1) · (x − T + W/2)² / 2W  if |2(x − T)| < W
          = (1/R − 1) · (x − T)              otherwise
```

Below the knee nothing happens; above it the output rises `1/R` dB per
input dB; inside it a quadratic joins the two with a matching value and
slope at both edges, so the curve has no corner. At the threshold itself a
soft knee already reduces by `(1 − 1/R)·W/8`. `static_gain_db` is the
function, and its test checks these values and the continuity.

### Parameters

| Parameter | Range | Default | Notes |
|---|---|---|---|
| Threshold | −60…0 dB | −18 dB | smoothed per sample |
| Ratio | 1…20 | 4:1 | log control; smoothed |
| Attack | 0.1…100 ms | 10 ms | |
| Release | 10…2000 ms | 150 ms | |
| Knee | 0…24 dB | 6 dB | smoothed |
| Makeup | 0…24 dB | 0 dB | smoothed, in dB |
| Mix | 0…100 % | 100 % | parallel compression |
| Detector | Peak / RMS | Peak | RMS averages over 10 ms |

Threshold, ratio and knee are smoothed (5 ms, like every parameter)
because a jump in any of them is a jump in gain, and with a 0.1 ms attack
the gain would follow it at once. The RMS follower runs in peak mode too,
so switching detectors doesn't start from silence.

The cost is a `log10` and a `pow` per frame. That's cheap next to the
engine's other work, and avoiding it (a lookup table, or computing the gain
at the control rate) would make a fast attack step.

## Gate

```
level = follower(max(|L|, |R|), attack 0, release 10 ms)
open  when level ≥ T
close when level < T − 3 dB, after the hold time has run out
gain_dB = follower(open ? 0 : range, attack, release)
```

- **Hysteresis** (3 dB) keeps a level sitting at the threshold from
  toggling the gate every few samples.
- **Hold** is counted in samples from the last time the level was above
  the threshold. The detector's short release follows the waveform
  closely; hold is what bridges the gaps between its peaks, and the gaps
  between syllables or hits.
- **The gain is smoothed in dB.** A linear one-pole closing from 1 towards
  10⁻⁴ drops most of the way in the first few milliseconds and then
  crawls; in dB the fade is even, which sounds like a natural decay.
  Opening uses the attack, closing the release.
- **Range** is the gain while closed: −80 dB is effectively silence,
  −10 dB just ducks the noise.
- A new gate starts open, so the first note isn't cut into while the
  attack runs.

The comparisons use linear levels precomputed in `set_param`, and the
gain's `pow` is skipped while fully open, so an open gate costs a compare
and a follower step per frame.

## Limiter

A brickwall: no output sample exceeds the ceiling. A compressor with an
infinite ratio and zero attack wouldn't be one — gain applied in the same
sample as the peak is either a click (instant) or too late (smoothed). The
fix is to look ahead: delay the audio and start lowering the gain before
the peak arrives.

With window `N = ceil(1.5 ms · Fs)` (72 at 48 kHz):

```
needed[n] = min(1, ceiling / max(|L|, |R|))           after the input gain
held[n]   = min(needed[n−N+1 ..= n])                  sliding minimum
rel[n]    = held[n]                        if held[n] < rel[n−1]
          = held[n] + p · (rel[n−1] − held[n])        otherwise (release)
gain[n]   = mean(rel[n−N+1 ..= n])                    moving average
out[n]    = in[n − (N−1)] · gain[n]
```

**Why it never overshoots.** Take a peak at input sample `p`. `held[n]`
includes `needed[p]` for every `n` from `p` to `p + N − 1`, so over those
samples `held ≤ needed[p]`, and `rel ≤ held` always (it drops to `held` at
once and rises towards it from below). `gain[p + N − 1]` averages exactly
`rel[p ..= p + N − 1]`, all at most `needed[p]`, and that is the sample
where the delayed peak comes out. So `|out| ≤ |in[p]| · needed[p] ≤
ceiling`. The test drives a sine 12 dB into the ceiling and an isolated
spike, and checks every sample.

**Why average and not just hold.** The held gain steps down; the moving
average turns each step into a linear ramp over `N` samples, 1.5 ms,
which is short enough to catch a transient and long enough not to click.
The release is exponential, from the smoothed parameter.

**Cost and memory.** The sliding minimum is a monotonic queue: new values
push out every larger one from the back, and the front leaves when it's
`N` samples old, so each sample enters and leaves once — amortised O(1)
per frame at any sample rate. The average is a running sum, in `f64` and
recomputed from scratch every `N` samples, so rounding can't accumulate.
The two delay lines, the averaged gains and the queue (values and
positions) are five `N`-long lines in the effect arena (ADR-0011 option 3),
so the instance in the pool stays small. Positions are below `N`, so they
are exact in an `f32`.

**Latency.** The audio is `N − 1` samples late: 71 at 48 kHz (1.48 ms).
There's no delay compensation yet (ADR-0011 §9), so a track with a
limiter plays that much behind the others; on the master chain it delays
everything equally and doesn't matter. `Limiter::latency` reports it.

| Parameter | Range | Default |
|---|---|---|
| Input | 0…24 dB | 0 dB |
| Ceiling | −24…0 dB | −1 dB |
| Release | 1…1000 ms | 100 ms |

Input and ceiling are smoothed per sample in linear gain. The ceiling is
a sample-peak ceiling: inter-sample peaks after a DAC's reconstruction
filter can still exceed it slightly, which is why the default leaves 1 dB.
True-peak limiting would need oversampling and is out of scope.

## Tests

- Followers: 63 % of a step after one attack time, and again after one
  release time; a 0 ms time jumps; `gain_to_db(0)` is finite.
- Compressor: the static curve's values and continuity; a steady level
  settles to the static curve (±0.05 dB); makeup; 0 % mix is exactly dry;
  the RMS detector reads a sine 3 dB below its peak; 63 % of the reduction
  after one attack time.
- Gate: passes above the threshold and settles at the range below; stays
  open inside the hysteresis; stays open for the hold time; opens in the
  attack time.
- Limiter: 71 samples of latency with audio below the ceiling passed
  through bit-exactly; no sample over the ceiling; recovery at the release
  rate; without its memory it passes audio through.
- Engine: a limiter on a track gets its arena region and delays the clip
  by its latency. Playwright: a master limiter holds a tone at its ceiling
  on the level meter.

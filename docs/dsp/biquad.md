# Biquad filters

Implementation: `crates/oxidaw-dsp/src/biquad.rs`, used by `eq3` and
`parametric_eq` (`crates/oxidaw-dsp/src/effects/`). Design decisions are in
[ADR-0011](../adr/0011-effects.md) §1; this note covers the math and why each
choice was made.

## Transfer function

A biquad is a second-order IIR filter:

```
        b0 + b1·z⁻¹ + b2·z⁻²
H(z) = ----------------------
        1  + a1·z⁻¹ + a2·z⁻²
```

`Coefficients::design` returns it already normalised (every coefficient
divided by `a0`), so the per-sample loop never divides.

## Designs: the RBJ Audio EQ Cookbook

All five shapes come from Robert Bristow-Johnson's *Audio EQ Cookbook*, the
de facto standard for EQ biquads (bilinear transform of the analog
prototypes, with the frequency pre-warped so `f0` lands where it's asked to).
Shared intermediates:

```
w0    = 2π · f0 / Fs
alpha = sin(w0) / (2Q)
A     = 10^(dBgain / 40)        // shelves and bells only
```

`A` is the *square root* of the linear gain: the cookbook splits the gain
between the zeros and the poles, which is what makes a bell's cut the exact
mirror of its boost.

| `FilterKind` | UI name | Cookbook design | Notes |
|---|---|---|---|
| `Peak` | Bell | peakingEQ | exactly `dBgain` at `f0`, → 0 dB far away |
| `LowShelf` | Low shelf | lowShelf (Q form) | `dBgain` at DC, `dBgain/2` at `f0` |
| `HighShelf` | High shelf | highShelf (Q form) | `dBgain` at Nyquist, `dBgain/2` at `f0` |
| `HighPass` | Low cut | HPF | 12 dB/oct; Q = 1/√2 is Butterworth (−3 dB at `f0`) |
| `LowPass` | High cut | LPF | same, mirrored |

`eq3` uses Q = 1/√2 for its shelves (the steepest shelf with no overshoot).
`parametric_eq` exposes Q on every band; a band set to *Off* uses the
identity coefficients and skips the filter entirely.

### Input clamping

`design` runs on the audio thread, so it clamps instead of rejecting input:
`f0` to `[1 Hz, 0.49·Fs]`, since at Nyquist `sin(w0)` = 0 and the design
degenerates, `Q` to `[0.05, 50]` and gain to ±48 dB. A non-finite input
returns `IDENTITY`. The descriptors already bound every parameter more
tightly; this is the last line of defence against a bad command.

## Structure: transposed direct form II

```
y  = b0·x + s1
s1 = b1·x − a1·y + s2
s2 = b2·x − a2·y
```

- **Two state words per channel**, not direct form I's four.
- **Safe under modulation.** The state holds partial sums rather than past
  outputs, so recomputing the coefficients mid-stream (a smoothed sweep)
  keeps the output continuous. Direct form I is the other common choice for
  modulation; TDF-II is equally good here and cheaper.
- **`f64` coefficients and state.** A 20 Hz shelf at 96 kHz puts the poles
  within ~1e-3 of the unit circle. With `f32` coefficients the response
  there rounds audibly off target, and `f32` state adds a noise floor. `f64`
  is a native type in wasm and on every native target, so it costs almost
  nothing. Samples stay `f32` at the effect boundary.

`StereoBiquad` shares one set of coefficients between two independent
channel states.

## Parameter smoothing at the control rate

Every continuous parameter goes through a `ControlParam`: a
`OnePoleSmoother` (5 ms, as elsewhere in the engine) that advances once
every `CONTROL_INTERVAL` = 32 samples instead of every sample.

- **Why 32.** A cookbook design costs a `sin`, a `cos`, a `pow` and a
  `sqrt`. At 32 samples that is 1.5 kHz at 48 kHz, fast enough that
  coefficient steps are inaudible and ~32× cheaper than redesigning per
  sample.
- **Log-domain smoothing for frequency and Q.** These are smoothed in
  `ln(value)`, so a sweep from 100 Hz to 10 kHz spends equal time in each
  octave. Gain is already logarithmic (dB), so it is smoothed linearly.
- **Idle cost.** A band only redesigns while its parameters are still
  moving: `dirty` is cleared once all three smoothers have settled.
- **Output gain** multiplies the signal directly, so `eq3` smooths it per
  sample like track gain.

When the engine creates an instance from a table record, `settle()` snaps
every smoother to its target. A new instance starts at its saved values
rather than sweeping up from the defaults.

## Denormals

A recursive filter fed silence decays towards zero forever. Below the
smallest normal float, every multiply can cost ~100× more on x86. The usual
fix is the CPU's FTZ/DAZ mode, but wasm has no such mode, and enabling it
only natively would break the M6 native-versus-browser parity test on
exactly these tails. So both state words go through `flush_f64` on every
sample: magnitudes below `1e-20` (about −400 dB) become exactly `0.0`, the
same way on both targets (`crates/oxidaw-dsp/src/denormal.rs`).

## Verification

Tests in `biquad.rs` check designs analytically with
`Coefficients::magnitude_db`, which evaluates `|H(e^{jω})|` directly:

- a bell has exactly its gain at `f0` and ≈0 dB at 20 Hz and 20 kHz;
- a shelf reaches its gain at the far end and half of it at the corner;
- a Butterworth cut is −3 dB at the corner;
- filtering a sine matches the analytic response, which checks the
  TDF-II loop against the design;
- channels are independent;
- bad input gives the identity, and a decaying tail flushes to exactly
  zero.

The EQ tests (`effects/eq3.rs`, `effects/parametric_eq.rs`) check that the
defaults are flat, that each band acts on its own region, that shape
choices round, and that a step change is smoothed rather than instant.

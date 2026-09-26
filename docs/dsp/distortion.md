# Distortion and oversampling

Implementation: `crates/oxidaw-dsp/src/oversample.rs` and
`crates/oxidaw-dsp/src/effects/distortion.rs`. Design decisions are in
[ADR-0011](../adr/0011-effects.md) (option 8B) and its 3d amendments; this
note covers the math and why each choice was made.

## Why oversample

A waveshaper is a memoryless curve `y = f(x)`. For a sine at `f₀` it gives
harmonics at `2f₀, 3f₀, …`, which fall off at a rate set by the curve:
fast for `tanh`, only as `1/n` for a hard clip's corners. At 48 kHz any
harmonic past 24 kHz folds back to `|k·48 kHz − n·f₀|`. That's a tone that
is not a harmonic of the note, and it is the "digital" grit of naive
distortion.

At 4× the sample rate the harmonics have room up to 96 kHz. The
downsampler's lowpass removes everything above 24 kHz before decimating,
so only the harmonics that belong in the audio band survive.

## The polyphase IIR half-band

Each 2× stage is a half-band lowpass built from two allpass chains
(Valenzuela and Constantinides; the coefficient design is Laurent de
Soras' HIIR):

```
H(z) = ½ · (A₀(z²) + z⁻¹·A₁(z²))
Aₖ(z²) = ∏ (cᵢ + z⁻²) / (1 + cᵢ·z⁻²)        (the cᵢ of branch k)
```

Coefficients alternate between the branches: index 0 goes to A₀, index 1
to A₁, and so on. Every section is one multiply:
`y = c·(x − y₋₁) + x₋₁`.

- **Upsampling:** the two branches run at the low rate on the same input
  sample, and their outputs are the two output samples (even, then odd).
  Zero-stuffing and filtering are done in one step, with no multiplies
  spent on the zeros.
- **Downsampling:** the even sample goes to one branch, the odd sample to
  the other, and their average is the output. Only the samples that are
  kept are computed.

Two stages give 4×:

| Stage | Rate | Coefficients | Transition band | Stopband |
|---|---|---|---|---|
| Steep (1× ↔ 2×) | 2× | 8 | 0.225–0.275 of the 2× rate (21.6–26.4 kHz at 48 kHz) | −86.7 dB |
| Gentle (2× ↔ 4×) | 4× | 4 | 0.13–0.37 of the 4× rate | −76 dB |

The gentle stage can be much cheaper because the steep stage has already
cut everything above 24 kHz: all the gentle one has to reject is the
image around the 2× rate, which is far from the band.

The coefficients come from `coefs(n, transition_bandwidth)`, a direct port
of HIIR's `compute_coefs_spec_order_tbw` (an elliptic design via Jacobi
theta series). It was run once in Python and the values are committed as
`f32` constants, `STEEP = coefs(8, 0.025)` and `GENTLE = coefs(4, 0.12)`,
so nothing is computed at run time. The stopband numbers above were
evaluated from `H(z)` over a dense frequency grid.

- **Why IIR:** see ADR-0011 option 8. A linear-phase FIR would give the
  same rejection for many more multiplies, plus latency.
- **Latency:** the round trip (up, then down) adds a group delay of about
  4.4 samples below 5 kHz at 48 kHz (0.09 ms), rising to about 9 samples
  at 18 kHz. That is below what plugin delay compensation would bother
  with, so `Distortion` reports no latency. The phase shift near Nyquist
  can't be heard after a waveshaper.
- **Cost:** per channel sample, 16 steep sections, 16 gentle sections
  (two gentle calls each way) and four shaper evaluations.
- **State only:** the coefficient tables are `const` and passed to
  `Branches::process`, not stored per instance. A stereo distortion holds
  384 bytes of filter state.

## The shapes

| Shape | `f(x)` | Character |
|---|---|---|
| Soft | `tanh(x)` | Rounded, odd harmonics falling fast |
| Hard | `clamp(x, −1, 1)` | Buzzy, odd harmonics falling as `1/n` |
| Tube | `tanh(x + 0.3) − tanh(0.3)` | Asymmetric, so it adds even harmonics |
| Fold | `sin(π/2 · x)` | Past ±1 the wave turns back instead of flattening |

- **Drive** (0–48 dB) is gain into the shaper, smoothed like every gain.
- **Tube's bias** is subtracted back out, so silence stays silent. A
  loud signal still gets a DC offset from the asymmetry, which the **DC
  blocker** removes after downsampling: `y = x − x₋₁ + p·y₋₁`, with
  `p = e^(−2π·10 Hz / rate)`.
- **Tone** is a 12 dB/oct lowpass (the EQ's `Band`) from 500 Hz to 20 kHz.
  At 20 kHz it is switched off, as the 3c filters are, so "fully open" is
  exactly transparent.
- **Output** (−24 to +12 dB) and **Mix** follow, with mix as the usual
  dry/wet crossfade.

## Measured aliasing

`distortion::tests` drives a 5501 Hz sine at half scale with 12 dB of
drive. Its harmonics above 24 kHz fold to frequencies that are not
harmonics, so they can be measured. The test takes the power of
everything that is neither DC nor a harmonic, relative to the total, over
one second, and compares it with the same shaper run at the base rate:

| Shape | Oversampled (alias power) | Test limit |
|---|---|---|
| Soft | −107 dB | −90 dB |
| Tube | −108 dB | −90 dB |
| Fold | −96 dB | −80 dB |
| Hard | −52 dB | −45 dB |

Each shape must also be at least 20 dB better than its naive version.

Hard clipping is the outlier. Its harmonics fall so slowly that plenty of
energy lies past 96 kHz, where 4× oversampling can't help. The fix would
be a band-limited clipper (ADAA or polyBLAMP) or more oversampling. At
−52 dB it is still far cleaner than the naive clip, and it is the shape
people pick when they want grit, so this was left as a follow-up.

## Tests

- `oversample::tests`: the upsampler keeps 1, 10 and 20 kHz at unity and
  their images below −70 dB; up then down is a sine delayed by a few
  samples; tones from 30 to 90 kHz at the 4× rate alias below −70 dB when
  downsampled.
- `distortion::tests`: the aliasing table above; Soft is clean at low
  levels and makes only odd harmonics; Tube adds even harmonics without
  DC; Hard clips at the right peak and Tone lowers the highs; Output and
  Mix scale and blend as specified.

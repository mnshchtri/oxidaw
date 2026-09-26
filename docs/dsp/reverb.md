# Delay, chorus and reverb

Implementation: `crates/oxidaw-dsp/src/{delay_line,lfo,fdn}.rs` and
`crates/oxidaw-dsp/src/effects/{delay,chorus,reverb}.rs`. Design decisions
are in [ADR-0011](../adr/0011-effects.md) (option 5 for the tempo, option 7
for the reverb algorithm) and its 3c amendments; this note covers the math
and why each choice was made.

All three keep their samples in the effect arena (ADR-0011 option 3). The
structs hold only positions, so the pool stays small however long the
delays are.

## Delay lines

`DelayLine` is a write position over a slice the caller passes in.
`tap(buf, d)` returns the sample pushed `d` pushes ago (1 = the latest).
`read(buf, d)` takes a fractional `d` and interpolates with a 4-point
cubic Hermite:

```
x0..x3 = tap(d−1), tap(d), tap(d+1), tap(d+2)      (d = whole part, t = fraction)
c1 = ½(x2 − x0)
c2 = x0 − 2.5·x1 + 2·x2 − ½·x3
c3 = ½(x3 − x0) + 1.5(x1 − x2)
y  = ((c3·t + c2)·t + c1)·t + x1
```

- **Why Hermite:** linear interpolation is a lowpass whose cutoff moves
  with the fraction. On a swept chorus that's an audible flutter in the
  highs. Hermite is flat to much higher frequencies for four reads and a
  few multiplies, and reproduces a straight line exactly.
- **Whole delays read exactly.** A `t` of 0 returns `tap(d)` untouched, so
  a fixed delay is bit-exact and the tests can compare samples with `==`.
  Times are converted as `ms × rate / 1000`, not `ms × 0.001 × rate`,
  because 0.001 isn't exact in an `f32` and would turn 10 ms into
  480.00002 samples.

## Delay

```
d        = sync ? beats × seconds_per_beat × rate : time_ms × rate / 1000
d        = min(d, 2 s × rate), glided (one-pole, 50 ms)
echo     = highcut(lowcut(read(line, d)))
line     ← in + feedback · echo                  (stereo)
line_L   ← ½(in_L + in_R) + feedback · echo_R    (ping-pong)
line_R   ← feedback · echo_L
out      = in + mix · (echo − in)
```

- **Tempo sync.** The engine's tempo table gives `seconds_per_beat` at
  the playhead once per block (ADR-0011 option 5), so a synced delay
  follows tempo changes during playback with no main-thread round trip.
  Note values are in quarter notes: `1/8.` is 0.75, `1/4T` is ⅔. At slow
  tempos a long note can exceed the 2 s line, and is clamped to it.
- **Glide.** A new time moves the read point over about 50 ms instead of
  jumping to it. Jumping would click; gliding bends the echoes' pitch
  briefly, as a tape delay does.
- **Filters on the echoes, in the loop.** The filter output is both what
  you hear and what's fed back, so every repeat is darker (or thinner)
  than the last. The low cut at its 20 Hz minimum and the high cut at its
  20 kHz maximum are off, so a delay with both open is transparent.
- **Ping-pong** feeds the input to the left only and crosses each echo
  over, so the repeats alternate sides.
- **Feedback stops at 95 %:** with filters off, 100 % would repeat
  forever.

## Chorus and flanger

```
delay(t) = base + depth · ½(1 + sin(2π·rate·t + φ))     φ = 0 left, spread·π right
wet      = read(line, delay(t))
line     ← in + feedback · wet
out      = in + mix · (wet − in)
```

The sweep goes *up* from the base delay, never below it, so a 1 ms
flanger never tries to read into the future. A chorus is a base delay of
about 7 ms, a couple of ms of depth, a slow rate and no feedback. A
flanger is a 1–3 ms base with feedback: the comb filter's notches sweep,
and negative feedback moves them by half a spacing, which gives a hollower
sound. The spread puts the right channel's LFO up to half a cycle behind
the left, for width.

`Lfo` keeps its phase in cycles as an `f64`. At 0.05 Hz the per-sample
increment is 10⁻⁶, which an `f32` phase near 1.0 would round badly.

## Reverb: why an FDN, not Freeverb

ADR-0011 option 7 chose a feedback delay network over Freeverb:

- **Freeverb** is 8 parallel combs and 4 series allpasses per channel.
  Each comb is its own resonator with no coupling, so echo density grows
  only as fast as the allpasses smear it, and transients ring
  metallically. Its lengths are tuned in samples at 44.1 kHz, so it
  sounds different at 48 or 96 kHz.
- **An FDN** couples its lines through a feedback matrix: every echo
  feeds every line, so density grows exponentially. The decay time maps
  straight to per-line gains, and lengths set in milliseconds behave the
  same at any rate. It costs about the same.

### Structure

```
in_L → predelay → 4 allpasses ─┐        ┌→ taps_L → width → mix
                               ├→ FDN ──┤
in_R → predelay → 4 allpasses ─┘        └→ taps_R ┘
```

**Predelay** (0–200 ms, read with interpolation so a change glides)
separates the dry sound from the reverb, which keeps a voice clear.

**Diffusers:** four Schroeder allpasses per channel (4.8, 3.6, 12.7 and
9.3 ms on the left, slightly different on the right), gain 0.6:

```
w = x + g · line[−M]
y = line[−M] − g · w
```

Flat magnitude, but each one smears an impulse into a train of echoes, so
the network is fed something that's already dense. Without them the first
few hundred milliseconds of the tail sound like discrete repeats.

**The FDN:** 8 lines of 31.3, 37.9, 43.1, 49.7, 56.3, 63.1, 71.9 and
83.3 ms. They span a bit more than an octave and none is a multiple of
another, so their resonances interleave instead of piling up. Each sample:

```
y_i  = line_i[−L_i]
lp_i = y_i + a · (lp_i − y_i)                  damping lowpass
f_i  = g_i · lp_i                              decay gain
line_i ← f_i − (2/8) · Σ f  +  in_i            Householder feedback
```

**Householder matrix** `A = I − (2/N)·11ᵀ`. It's orthogonal, so it
neither adds nor removes energy: the decay is controlled entirely by
`g_i`. And it's dense (every line feeds every other) at the cost of one
sum and one multiply, where a general 8×8 matrix is 64 multiplies.

**Decay.** A path through line `i` takes `L_i` samples, so for the whole
network to lose 60 dB in `T60` seconds every line needs the same loss per
sample:

```
g_i = 10^(−3 · L_i / (T60 · rate))
```

**Damping** is a one-pole lowpass in each loop, with
`a = exp(−2π · f_c / rate)`. Its DC gain is 1, so `T60` holds at low
frequencies, and above `f_c` each pass loses more, so the highs die first,
as in a real room where air and soft surfaces absorb them. The parameter
is the cutoff in Hz, rather than a percentage, so it means the same thing
at every rate. At its 20 kHz maximum the lowpass is off.

**Stereo.** The left input feeds the even lines and the right the odd
ones. The outputs are two orthogonal sign patterns over all 8 lines, so
the channels carry the same tail energy without being the same signal.
Width scales the side (`L − R`) of the wet signal, so 0 % is mono.

**Level.** The taps are scaled by 0.35, which puts the wet level of noise
within a few dB of the input at the default 2 s decay. A longer decay is
louder, as in a larger room.

**Memory:** 2 × 200 ms of predelay, 2 × ~31 ms of diffusers and 437 ms of
FDN lines, about 0.9 s, laid out in one 1 s arena line. The test checks
that it fits at every rate from 22.05 to 192 kHz.

## Tests

- `delay_line`: exact taps and whole reads, and cubic reads of a ramp and
  a sine.
- `lfo`: one period at the rate, and the phase offsets.
- `fdn`: the energy decay curve (Schroeder integral) falls 60 dB in
  `T60`, within 5 %.
- Delay: echoes at exactly the delay, repeating at the feedback, and
  nothing else; synced times at two tempos, and the 2 s clamp; ping-pong
  alternates sides; the high cut filters the echoes and leaves the band
  below it untouched; a time change glides.
- Chorus: with no depth it's an exact delay with (negative) feedback; the
  echoes of an impulse train follow the LFO sweep; spread puts the right
  channel half a cycle behind.
- Reverb: RT60 within 10 % at 0.5 s and 2 s; damping removes highs from
  the late tail; predelay holds the tail back and 0 % width is mono; the
  wet level of noise is within 6 dB of the input; the layout fits at
  every rate.
- Playwright: a master reverb is still audible on the meter 2.5 s after a
  half-second clip ends.

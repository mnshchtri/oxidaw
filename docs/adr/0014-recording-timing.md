# ADR-0014: Recording timing — engine metronome from a published click grid, count-in without moving the playhead, loopback calibration through the capture ring

## Status
Accepted (2026-09-26). Details phase R2 of [ADR-0012](0012-audio-recording.md) §7, which gives it one line ("loopback latency calibration tool; metronome with a 1-bar count-in"). R2 changes the engine, so it needs a layout bump and its own decision before code. Builds on ADR-0010 (tempo map), ADR-0011 (double-buffered tables) and ADR-0012 (capture ring, compensation).

## Context

- **The engine knows tempo but not meter.** Since layout v3 it reads a tempo table of `{ start_frame, seconds_per_beat }` segments. It has no bar lines, so it can't accent a downbeat or click in eighths for 6/8.
- **The page already computes the grid.** `TempoMap.gridSegments()` splits the song into stretches of constant tempo and meter, each with its bar-line phase. The timeline draws its grid from them.
- **Takes are compensated by an estimate.** R1 uses `baseLatency + outputLatency + input latency` plus a manual offset. Browsers report some parts, and some of what they report is wrong. The user records a guitar through a Focusrite interface, so a loopback measurement (cable from an output to an input, or the interface's loopback) gives the true round trip.
- **The capture ring already timestamps input** with the playhead of each chunk (ADR-0012 §2), and records taken while stopped are marked and discarded.

## Options Considered

**Where the click is made:**

1. **Clips of a click sample** in the arrangement. No engine change, but a long song fills the 1024-entry clip table, and every tempo edit rewrites hundreds of entries.
2. **Main-thread `OscillatorNode`s scheduled on the AudioContext clock.** They drift from the engine's playhead by a render quantum or more, can't follow seeks sample-accurately, and don't stop together with the engine.
3. **In the engine, from a small click-grid table the page publishes** alongside the tempo table. **Chosen.** Sample-accurate against the same playhead that places clips and timestamps captures, allocation-free, and a few dozen entries cover any song.

**Count-in when recording from the playhead:**

1. **Start the transport one bar early.** It breaks at bar 1, where the timeline would have to go negative, and it plays one bar of the song under the count.
2. **A pre-roll counter in the engine:** the transport is started with a count-in length, the engine plays only clicks for that many frames with the playhead held, then the song starts. **Chosen.** It works at bar 1, and capture records made during it carry the "stopped" marker, so the recorder Worker already discards them.

**Calibration signal:**

1. **A separate test tone and recorder.** A second capture path to build and test.
2. **The metronome itself plus the existing capture ring.** **Chosen.** Play eight clicks through the engine with capture on, find each click's onset in the captured input, and subtract the frame it was scheduled at. The median is the round trip, and the spread tells whether the measurement can be trusted.

## Decision

### 1. Metronome in the engine

- **Click grid table** (layout v5): two tables of up to 128 segments, swapped with the arrangement like the tempo tables. Each segment is 16 bytes: `{ start_frame u32, clicks_per_bar u16, first_click_in_bar u16, frames_per_click f64 }`. `f64` because a click position is `start_frame + n × frames_per_click`, and an `f32` period would drift by several frames over a long segment.
- The page builds it from `TempoMap.gridSegments()`. One click per grid beat (the signature's denominator: quarters in 4/4, eighths in 6/8). Click 0 of each bar is the accent.
- **Sound:** a synthesised click (a short, decaying sine burst: 1.5 kHz accent, 1 kHz other beats, about 30 ms). It needs no sample memory and sounds the same at every sample rate. It's rendered into the master bus **after** the master chain and fader, so effects don't colour it, and it isn't captured (capture reads the input, not the output).
- **Commands:** `262 CMD_METRONOME` (`value` 0 off, 1 on); `263 CMD_METRONOME_GAIN` (linear gain, smoothed like the track gains).
- **When it plays:** during playback and recording when it's on, and always during a count-in or calibration.

### 2. Count-in

- `CMD_TRANSPORT_PLAY` gains an argument: `value` = count-in frames (0 = none, as today). While the count-in lasts, the engine plays clicks from a bar anchored so the count ends exactly on the playhead, and holds the playhead. Capture records are marked stopped.
- The page computes the length as one bar of the meter at the playhead, at the tempo there.
- **UI:** a metronome toggle and a count-in toggle (1 bar) in the transport, and a click volume in the Input drawer. Both toggles are saved per browser, like the input device, not in the project.
- Count-in applies to Record only. Play starts straight away.

### 3. Loopback calibration

- **In the Input drawer:** step-by-step instructions (connect an output to an input with a cable, or turn on the interface's loopback, and turn Direct Monitor off). Press Measure.
- The page seeks one bar past the end of the last clip, where the song is silent, turns on capture and the metronome, and plays eight clicks. Afterwards the playhead goes back where it was. Monitoring is off during the measurement, so the input can't feed back. The recorder Worker gets a **calibration mode** that returns the captured input to the page in memory instead of writing takes.
- **Detection:** for each scheduled click frame, look in the following 0–500 ms of input for the first sample above half of that window's peak. The difference is one round-trip measurement. Accept when at least six of the eight clicks are found and the spread (max − min) is under 1 ms. Otherwise say why (no signal, too noisy, inconsistent) and offer to try again.
- The result is stored per input device and sample rate in `localStorage`, and it **replaces** the estimate in the compensation. The manual offset still adds on top. The drawer shows which one is in use and the date it was measured.
- A **"Check"** button repeats the measurement with the calibration applied and reports the residual, which should be within ±1 ms.

### 4. Shared-memory layout v5

`OXIDAW_LAYOUT_VERSION = 5`, a strict extension of v4. The click grid tables go right after the capture block. `SHM_BYTES` grows by 2 × (0x40 header + 128 × 16) = 4224 bytes. The metronome's state (on, gain, count-in remaining) lives in the engine, not in shared memory. The exact offsets are frozen in ARCHITECTURE §10 when the code lands. The wasm is rebuilt with the pinned toolchain, and CI's byte-diff checks it.

### 5. No schema change

Metronome, count-in and calibration are about the machine and how the user works, not the song, so the project schema stays at v6.

### 6. Tests

- **Engine unit tests:**
  - clicks land on the exact frames of the grid, across a tempo change and a meter change, and across a render-quantum boundary;
  - the accent falls on click 0 of each bar;
  - a count-in holds the playhead for its length, then starts;
  - capture records during a count-in are marked stopped;
  - the metronome is silent when off, and a seek lands on the right click phase.
- **TypeScript unit tests:**
  - the click grid built from tempo and meter maps (4/4, 6/8, a mid-song change);
  - onset detection on synthetic input (clean, noisy, missing clicks, inconsistent).
- **Playwright:**
  - count-in delays the take's start by one bar with a fake input device;
  - the toggles persist across a reload;
  - calibration, run against a fake loopback. Chromium's fake device plays a fixed tone, not our output, so this test injects the input through the Worker's calibration hook, and the real loopback is checked by hand with the Scarlett.

## Consequences

- **Good:**
  - Clicks and takes share one clock, so a take recorded to the click lines up with the grid it heard.
  - Calibration uses the path a take uses, so what it measures is what compensation needs.
  - The count-in works at bar 1.
- **Engine and layout change** (v5): an engine rebuild and more real-time code (a click oscillator and a grid lookup per block, both allocation-free).
- **The click isn't in exports** (M6) and is never recorded, which is the usual behaviour.
- **Calibration needs a cable or a loopback-capable interface.** Without one, the estimate and the manual offset remain.
- The Playwright calibration test can't exercise a real round trip; that stays a manual check, listed in the phase report.

## Amendments during R2

Found while building; none changes the design.

- **Command tags `7` and `8`, not `262` and `263`.** The metronome is global, and `256`+ are per-track and per-effect tags; `7`–`255` are the reserved global range.
- **The count-in length rides in `CMD_TRANSPORT_PLAY`'s `target_id`**, not `value`: it's a whole frame count, and a `u32` holds any length exactly where an `f32` stops at 2²⁴.
- **A `COUNTING_IN` status flag (`0x10`)**, so the record button can show the count-in and the tests can wait for it; `PLAYING` alone can't tell it from playback.
- **The count-in without a grid** uses 120 BPM with four clicks per bar, so an empty click table still counts in.
- **Segments too short to hold a click are left out** of the click grid, and `clickFrames` rounds exactly like the engine, so calibration expects each click on the frame it's played.
- **Calibration is keyed by input device and sample rate** (`default` for the system default), since the round trip changes with both.
- **While measuring**, the click is forced on (at −6 dB if the volume is at its bottom), monitoring is forced off so the input doesn't feed back, and Play and Record are disabled.
- **The click volume is in dB**, −40 (off) to 0, like the other faders.
- **The Playwright calibration test runs the real pipeline** against Chromium's fake beep, which gives "inconsistent", and checks that the measurement runs, reports and restores the playhead. No calibration hook was added to the Worker: it would ship in the production build just for a test. The onset detection itself is unit-tested on synthetic input, and a real loopback is checked by hand.

## Links

- ADR-0010 (tempo map, grid), ADR-0011 (double-buffered tables), ADR-0012 §2, §4, §7 (capture, compensation, phase R2).
- MDN: `AudioContext.outputLatency`, `AudioContext.baseLatency`, `MediaTrackSettings.latency`.

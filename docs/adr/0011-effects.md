# ADR-0011: Effects — static-dispatch effect pool, published chains, effect memory arena, schema v4, layout v3

## Status
Accepted. Covers M3 (`docs/MILESTONES.md`). Builds on [ADR-0001](0001-audio-runtime-wasm-audioworklet.md) (no allocation on the audio thread), [ADR-0002](0002-main-thread-audio-thread-communication.md) (command ring), [ADR-0007](0007-project-model-undo-crdt-readiness.md) (a UUID for every effect instance), [ADR-0009](0009-audio-tracks.md) (double-buffered tables, shared sample memory) and [ADR-0010](0010-tempo-map.md) (which deferred the engine's tempo table to its first consumer: the tempo-synced delay).

## Context

M3 asks for:
- EQ (3-band and parametric), compressor, limiter, gate, a tempo-synced delay, chorus/flanger, reverb and distortion with oversampling;
- an `Effect` trait with parameter descriptors, and a control panel generated from them;
- versioned JSON presets, including four factory presets;
- an effects rack with drag-to-reorder insert slots.

The constraints that shape the design:

- **The engine has no allocator.** `oxidaw-dsp` and `oxidaw-engine` are `no_std` without `alloc`. The engine is one `static` in `oxidaw-wasm`, and every buffer is a fixed-size array. So there's no `Box<dyn Effect>` and no `Vec` of delay samples. A 2 s stereo delay at 96 kHz alone needs 1.5 MB, so sizing every possible instance statically isn't an option.
- **Commands are 16 bytes** (`tag, target_id, value, sample_offset`) and **can be dropped** when the ring is full (ADR-0002's backpressure policy). A command can carry one parameter value. It can't carry a whole chain, and losing an "add effect" would leave the engine's graph out of step with the project for good.
- **The engine is frame-only.** It has no tempo, so a synced delay can't compute its own delay time.
- **The UI needs the descriptors** (ids, ranges, units, defaults) to generate panels and validate projects. The dependency rule says `oxidaw-project` depends on neither the DSP crate nor the engine crate (ARCHITECTURE §4).
- **M6 parity:** the native renderer must produce the same samples from the same project. Anything that differs between targets breaks that: hardware flush-to-zero of denormals, fast-math approximations, or a different processing order.
- **ARCHITECTURE §1.2** says "denormals flushed to zero". Wasm has no FTZ/DAZ mode, so that has to be done in code.

## Options Considered

**1. How the engine holds effect instances**

- **A. `dyn Effect` trait objects.** They need `Box` (an allocator) or `&'static mut` into a hand-rolled arena. Every call goes through a vtable, and the trait can't have associated constants for its descriptor.
- **B. A fixed pool of an `enum` with one variant per effect type,** dispatched by `match`. **Chosen.** No allocation, and the compiler can inline each effect's `process` (static dispatch). The pool's size is the largest variant times the pool length. Small state stays inline; big buffers live in the arena (option 3). Adding an effect type means adding a variant, which is fine for a closed, built-in set. Third-party plugins aren't planned.

**2. How chains (which effects, in what order) reach the engine**

- **A. Commands** (`AddEffect`, `RemoveEffect`, `MoveEffect`), as sketched in ARCHITECTURE §8. A dropped command desyncs the graph for good, and reordering needs several commands to apply atomically.
- **B. A double-buffered effect table, published with the arrangement swap** (ADR-0009 §3). **Chosen.** The main thread writes the whole chain layout into the inactive table, and one `CMD_ARRANGEMENT_SWAP` switches clips, chains and the tempo table together. It's atomic and self-healing, and the ack protocol already exists. Live parameter changes still go through commands (option 4). This **deviates from ARCHITECTURE §8's sequence diagram**, which gets updated.

**3. Where delay lines, reverb tanks and oversampler history live**

- **A. Static arrays sized for the worst case** (every instance could be a 2 s delay at 96 kHz). That's hundreds of MB of `.bss`.
- **B. An effect memory arena in wasm linear memory,** grown by the main thread with `memory.grow` like the sample bank (ADR-0009). **Chosen.**
  - Each effect type declares how many `f32`s it needs at a given sample rate.
  - When an effect is added, the main thread hands out a region, **zeroes it itself**, and records its offset and length in the effect table.
  - The engine bounds-checks each region against the memory size, exactly as it does for sample buffers. An effect with a bad region is bypassed, never read out of bounds.
  - A freed region is reused only after the engine has acknowledged the generation that dropped it, so a live instance never sees its memory change.
  - Regions come from a per-size free list, because wasm memory can't shrink. The 1 GiB cap is shared with samples, and running out is reported like "sample memory full".

**4. Parameter changes**

- **A. Republish the table on every knob movement.** Each publish waits for an ack, so fast drags would lag by frames.
- **B. `CMD_EFFECT_PARAM` commands with a resend-on-mismatch sync.** **Chosen.** This mirrors how `ArrangementSync` handles gain and pan. The main thread remembers the last value it sent for each (instance, parameter). A dropped push isn't recorded as sent, so it's retried on the next animation frame. The effect table also carries all parameter values. The engine uses them only when it **creates** an instance, so a new effect starts with the right settings without waiting for commands.

**5. Tempo for the synced delay**

- **A. The main thread converts "1/8 note" to milliseconds using the tempo at the playhead,** and resends when it changes. It would be late at every tempo change during playback.
- **B. A tempo segment table in the engine** (`start_frame u32, seconds_per_beat f32` per segment), published with the arrangement. **Chosen.** ADR-0010 deferred this table until something needed it, and the delay is that consumer. The engine looks up the segment at the playhead once per block (a binary search, as in `TempoMap`).

**6. Where the descriptors live, and how TypeScript and `oxidaw-project` get them**

- **A. Hand-maintain the descriptors in TypeScript and Rust.** They'd drift apart.
- **B. Make `oxidaw-project` depend on `oxidaw-dsp`.** That breaks the ARCHITECTURE §4 dependency rule, which would need its own decision.
- **C. `oxidaw-dsp` owns them as `const` data,** and a test **generates `effect-catalog.json`**. **Chosen.**
  - The file is committed in `crates/oxidaw-project/`. `oxidaw-project` reads it with `include_str!` to validate projects and presets, and the web app imports it.
  - A test in `oxidaw-dsp` fails if the committed file is stale. Running it with `UPDATE_CATALOG=1` rewrites the file.
  - This is the same "committed artifact, checked in CI" approach as the engine wasm byte-diff.

**7. Reverb algorithm** (ARCHITECTURE §12 asks for a justified choice)

- **A. Freeverb** (8 parallel comb filters and 4 series allpass filters per channel). Well known and cheap, but it rings metallically on transients, echo density grows slowly, and its tuning is fixed for 44.1 kHz.
- **B. A feedback delay network (FDN):** 8 delay lines, a Householder feedback matrix (O(N), no multiplications by a full matrix), per-line damping for frequency-dependent decay, and a short allpass diffuser in front. **Chosen.** It builds density faster with fewer resonances, and decay time and damping map directly to the loop gains. Line lengths are chosen in seconds, so it behaves the same at every sample rate. It costs about as much as Freeverb. The derivation goes in `docs/dsp/reverb.md` with the implementation.

**8. Oversampling for distortion**

- **A. Linear-phase FIR half-band filters.** A clean phase response, but they add latency, and there's no latency compensation yet (see Consequences).
- **B. A cascade of two 2× polyphase IIR half-band stages** (allpass pairs), giving 4×. **Chosen.** Very cheap and nearly zero latency. The phase shift near Nyquist is inaudible after a waveshaper.

## Decision

### 1. `oxidaw-dsp`: primitives, the `Effect` trait and descriptors

- **Primitives:**
  - `biquad` (RBJ cookbook, transposed direct form II);
  - `envelope` (attack/release peak and RMS followers);
  - `delay_line` (a fractional read over a caller-provided `&mut [f32]`);
  - `lfo`;
  - `halfband` (the polyphase IIR stage);
  - `fdn`.
- **The trait**, sketched below; the exact signatures are settled in the code:

  ```rust
  pub trait Effect {
      const DESCRIPTOR: &'static EffectDescriptor;
      /// Arena f32s needed at `sample_rate` (0 for most effects).
      fn memory_len(sample_rate: f32) -> usize;
      fn new(sample_rate: f32) -> Self;
      /// A plain value in the parameter's unit; the effect clamps it and smooths it internally.
      fn set_param(&mut self, index: usize, value: f32);
      /// In place, interleaved stereo, `frames` frames.
      fn process(&mut self, io: &mut [f32], memory: &mut [f32], ctx: &ProcessContext);
  }
  ```

  `ProcessContext` carries the sample rate and `seconds_per_beat` at the start of the block.
- **`ParamDescriptor`:**
  - `id` is stable, and is what the project stores.
  - `name`, and `unit` (dB, Hz, ms, %, ratio, or none).
  - `min`, `max`, `default`, and `scale`: linear, log or choice. Choice parameters carry the option labels, such as the synced note values `1/4`, `1/8.`, `1/16` and so on.
  - At most 16 parameters per effect.
- **Effects:** `eq3`, `parametric_eq` (4 bands), `compressor`, `limiter`, `gate`, `delay`, `chorus` (a flanger is chorus with a short delay and feedback, so one type covers both), `reverb` and `distortion`.
- **Denormals** are flushed **in code**, deterministically on both targets: `flush(x)` zeroes `|x| < 1e-20` on every feedback state variable, meaning filter memories, delay feedback and FDN lines. Native builds must not enable hardware FTZ either, or M6 parity breaks. ARCHITECTURE §1.2's wording is clarified to match.
- **Smoothing:**
  - Every continuous parameter is smoothed with `OnePoleSmoother` (5 ms, as elsewhere).
  - Filter coefficients are recomputed from the smoothed values every 32 samples, not every sample, for cost.
  - Bypass is a 5 ms crossfade between the dry and wet signal, so toggling never clicks.

### 2. Engine: the pool, chains and routing

- **Limits:**
  - `MAX_EFFECTS = 256` instances, in a static `[EffectSlot; 256]` where `EffectSlot` is the enum from option 1.
  - Up to `MAX_INSERTS = 8` effects per chain.
  - Chains: 64 tracks plus the master.
- **Signal flow:**
  - Each track: clips → the track's insert chain (post-fader is left for a later send/return design) → gain/pan → master sum.
  - Master: master sum → the master chain → output.
  - This means pre-fader inserts, which is where Logic, Ableton and Reaper put them.
- **Swapping chains:** on `CMD_ARRANGEMENT_SWAP`, the engine rebuilds each chain's fixed-size order array from the effect table.
  - An entry whose `(instance_slot, epoch)` is new creates the instance with the table's parameter values. Its arena region was already zeroed by the main thread.
  - An instance that keeps its slot and epoch keeps its state. That means reordering or bypassing doesn't cut off a reverb tail.
- **Bad data** — an unknown type id, a bad region, or an instance slot out of range — bypasses that entry. The engine never panics on it.

### 3. Shared-memory layout v3

`OXIDAW_LAYOUT_VERSION = 3`. The exact offsets are frozen in ARCHITECTURE §10 when phase 3a lands.

- **Effect tables A and B,** swapped together with the arrangement tables:
  - a header `{ count u32 }`;
  - `MAX_EFFECTS × 128 B` records: `instance_slot u32, type_id u32, epoch u32, chain u32 (0 = master, 1 + track slot), position u32, enabled u32, arena_offset u32 (bytes), arena_len u32 (f32s), params [f32; 16]`, then reserved space.
- **Tempo tables A and B:** a header `{ count u32 }`, plus up to 1024 `{ start_frame u32, seconds_per_beat f32 }` records.
- **Commands:**
  - `258 CMD_EFFECT_PARAM`: `target_id = instance_slot << 8 | param_index`; `value` is a plain value in the parameter's unit.
  - `259 CMD_EFFECT_ENABLED`: `target_id = instance_slot`; `value` is 0 or 1.
- The engine wasm's byte-diffed artifact changes, as expected for a layout bump.

### 4. Project schema v4

- `Track.effects: EffectInstance[]` and `Project.masterEffects: EffectInstance[]`, in chain order.
- `EffectInstance` is `{ id: UUID, type: string, enabled: boolean, params: Record<paramId, number> }`.
  - Entries are addressed by `id` (ADR-0007). Their order is the array order.
- **Validation against the catalog:**
  - The type must exist, and every parameter must be known, finite and within its range.
  - Choice parameters must be integers.
  - At most 8 effects per chain.
- **Missing parameters take their default on load.** That's the forward path for adding a parameter to an effect without a schema bump. Removing or renaming a parameter *does* need a migration.
- **Migration v3 → v4:** add empty chains.

### 5. Main thread: `EffectSync`

`EffectSync` is a companion to `ArrangementSync`, called every animation frame.

- **Assigning resources:** it gives each effect UUID an instance slot, an epoch and an arena region, and keeps a map from UUID to slot.
- **Publishing chains:** when the chain layout changes, it writes the inactive effect table, which goes out with the next swap.
- **Parameters and bypass:** it compares the project's values against the values last sent for each instance, and pushes commands for the differences, so dropped commands are retried.
- **Freeing:** it releases slots and regions only after the removing generation is acknowledged.
- **Engine restarts:** on a new engine instance, everything is republished, as `ArrangementSync` does today.

### 6. UI

- **Rack:** a panel in the bottom drawer for the selected track, opened from an **FX** button on the track header and on the channel strip. The master strip has one too.
  - The chain is a vertical list of slots. Each slot has bypass, remove and an expand toggle that shows its panel.
  - "+ Add effect" is a menu built from the catalog.
- **Reordering:** drag-to-reorder uses HTML5 drag and drop. **Move up/down buttons** and Alt+↑/↓ do the same from the keyboard, because drag and drop alone isn't accessible.
- **Generated panel:** one control per descriptor.
  - A slider with a formatted value (`-6.0 dB`, `1.20 kHz`, `250 ms`) and click-to-type.
  - The log scale is used for Hz and ms.
  - Choice parameters are a `<select>`.
  - Knobs are left for a later polish pass. Sliders are accessible for free.
- **Editing:** every edit is undoable. A slider drag merges into one undo step, using the same merge key idea as tempo edits: `fx:<id>:<param>`.

### 7. Presets

- **Format:** `{ schemaVersion: 1, name, effects: [{ type, enabled, params }] }`. It's a chain without UUIDs; applying it gives each effect a new UUID.
  - A preset with a single effect also shows up in that effect's own preset menu.
  - `oxidaw-project` validates presets against the same catalog, and migrates them the same way projects are migrated.
- **Factory presets:** "Vocal Warmth", "Punchy Drums", "Lo-Fi" and "Big Room Reverb" are committed JSON in `crates/oxidaw-project/presets/`. Rust tests validate them, and the web app bundles them.
- **User presets** are stored in IndexedDB until M5 moves presets to the server. They can be saved from the rack (the whole chain or a single slot), renamed and deleted.
- **Applying a chain preset replaces the chain,** as one undoable edit.

### 8. Delivery in four phases, one PR each

| Phase | Contents |
|---|---|
| **3a — framework + EQ** | Trait, descriptors, generated catalog, pool, layout v3 (effect and tempo tables, commands), arena, schema v4, `EffectSync`, rack and generated panel with reorder, master chain, then `eq3` and `parametric_eq`. `docs/dsp/biquad.md`. |
| **3b — dynamics** | `compressor`, `limiter`, `gate`. `docs/dsp/dynamics.md`. |
| **3c — time and modulation** | `delay` (tempo sync), `chorus`, `reverb`. `docs/dsp/reverb.md`. |
| **3d — distortion + presets** | `distortion` with 4× oversampling, the preset format, factory presets, user presets. |

Each phase ends green (fmt, clippy, tests, e2e) and is reported before the next one starts. Each new effect gets DSP unit tests against analytic expectations: filter magnitude at test frequencies, compressor static curve, delay impulse position, reverb energy decay, oversampled aliasing below a threshold. Real-time safety needs no test of its own: the crates are `no_std` without `alloc`, so code that allocates doesn't compile.

### 9. Explicitly not in scope

- **Plugin delay compensation.** The limiter has 1.5 ms of lookahead, which puts a track with a limiter about 72 samples at 48 kHz behind the others. It's documented on the limiter, and PDC is designed with M4's recording latency compensation.
- **Sends, returns and buses.** Parallel reverb is done with the reverb's own mix control for now.
- **Gain-reduction meters** for dynamics effects, which would need a telemetry region per instance. That's a follow-up.
- **Sidechain.**
- **Automation of effect parameters** (M7).
- **Third-party plugins.**

## Consequences

**Positive**
- No allocation and no dynamic dispatch on the audio thread. Effects inline, and the real-time rules hold by construction.
- Chains change atomically and heal themselves after a failure, using the ack protocol that already works for clips. Only knob values ride the lossy ring, and those are retried.
- A single source of truth for descriptors, from DSP through to the UI, with CI catching drift.
- The engine gains its tempo table, which the metronome (M4) and MIDI (M7) will reuse.
- Deterministic denormal handling keeps M6 parity achievable.

**Negative / costs**
- **Layout v3 and schema v4 bumps.** Older builds refuse the newer documents (ADR-0008).
- **A closed effect set:** adding an effect means touching the enum, the catalog and the UI build.
- **Effect memory is never returned to the browser,** only reused. A session that adds and removes many large delays keeps its high-water mark until reload.
- **Pre-fader inserts only, with no sends.** Parallel processing needs sends, which come later.
- **No latency compensation.** The limiter's lookahead shifts its track slightly.
- **ARCHITECTURE §8's sequence diagram** (commands for add and remove) becomes outdated and gets redrawn.

## Amendments during 3b (2026-09-26)

- **The limiter's latency is 71 samples at 48 kHz, not 72.** The lookahead window is `N = ceil(1.5 ms × rate)` = 72 samples; holding and averaging the gain over `N` samples each is covered by delaying the audio `N − 1` (`docs/dsp/dynamics.md`). `Limiter::latency` reports it for the PDC work.
- **The limiter's arena memory is five lines**, not only the two delay lines: the averaged gains and the sliding minimum's queue (values and positions) live there too, so the instance stays small in the pool whatever the sample rate.
- **The gate's hysteresis is fixed at 3 dB** rather than a parameter, and its detector's release at 10 ms: the hold time is the control that matters, and five parameters keep the panel readable.
- **The compressor's RMS window is fixed at 10 ms.** The detector is a choice parameter (Peak/RMS); the averaging time isn't exposed.
- **The rack shows sub-10 ms times with decimals** (`0.50 ms`, `2.5 ms`): the gate's attack goes down to 0.05 ms, which `toFixed(0)` showed as `0 ms`.

## Amendments during 3c (2026-09-26)

- **Synced delay times are clamped to the 2 s line.** A whole note at a slow tempo can be longer (8 s at 30 BPM); allocating for that would quadruple every delay's memory for an edge case.
- **Delay time changes glide over about 50 ms** (a one-pole on the read position) rather than the usual 5 ms parameter smoothing: 5 ms of sweep across hundreds of milliseconds of delay is a chirp.
- **Extreme settings switch filters off:** the delay's low cut at 20 Hz, its high cut at 20 kHz and the reverb's damping at 20 kHz. So "fully open" is exactly transparent, and the exact-sample tests hold.
- **The reverb's damping is a cutoff frequency in Hz**, not a percentage, so it means the same at every sample rate.
- **The chorus sweeps up from its delay** (`delay … delay + depth`), not around it, so a short flanger delay can't reach below zero.
- **Mix is a dry/wet crossfade** for all three (`out = in + mix·(wet − in)`), like the compressor's.
- **The reverb's arena memory is one 1 s line** holding predelay, diffusers and FDN lines together. `MemorySpec` describes equal lines, and these have eighteen different lengths.

## Amendments during 3d (2026-09-26)

- **Distortion parameters:** drive (0–48 dB), shape (Soft `tanh`, Hard clip, Tube biased `tanh`, Fold `sin`), tone (a lowpass from 500 Hz to 20 kHz, off at the top), output (−24 to +12 dB) and mix. A 10 Hz DC blocker after downsampling removes the Tube shape's offset. `docs/dsp/distortion.md` has the numbers.
- **Hard clipping aliases at −52 dB**, where the other shapes are below −95 dB. A clip's harmonics fall as `1/n`, and 4× oversampling can't reach the ones past 96 kHz. A band-limited clipper (ADAA) is a follow-up; the test holds it to −45 dB and to 20 dB better than the naive clip.
- **The oversampler's round trip adds about 4.4 samples of group delay** at 48 kHz (0.09 ms). It isn't reported as latency.
- **Preset validation includes the name rules** of project and track names: not blank, at most 100 characters. Rust and the web check the same things.
- **Factory presets are copied into `web/src/lib/effects/presets/`** because the web Docker build only sees `web/`. A Rust test fails if the copies drift; `UPDATE_PRESETS=1` rewrites them, as the catalog does.
- **Every factory preset writes out all of its parameters**, so changing a default later doesn't change what a preset sounds like.
- **User presets are a second IndexedDB object store,** `presets`, in the `oxidaw` database, whose version goes to 2 (ADR-0008). The upgrade creates whichever stores are missing, so existing projects are untouched.
- **Loading a preset into a slot keeps the slot's id** and replaces its enabled state and parameters, as one undo step. The chain's other effects are untouched.
- **The chain preset control is a popover, not a `role="menu"`,** because it holds text fields (save and rename).
- **The engine static is `MaybeUninit<Engine>`, not `Option<Engine>`.** `None` was encoded in a niche inside `Engine`, so the linker stored the whole engine image in the wasm file. With the distortion's larger slot that reached 294 KB. Now the file is 80 KB (`docs/dsp/wasm-abi.md`).
- **The oversampler's coefficients are constants passed in, not stored per instance.** This keeps the distortion (584 bytes) within clippy's `large_enum_variant` margin of the other effects, and so every pool slot small.

## Links
[ADR-0001](0001-audio-runtime-wasm-audioworklet.md), [ADR-0002](0002-main-thread-audio-thread-communication.md), [ADR-0007](0007-project-model-undo-crdt-readiness.md), [ADR-0009](0009-audio-tracks.md), [ADR-0010](0010-tempo-map.md), `docs/MILESTONES.md` (M3), `docs/ARCHITECTURE.md` §1, §4, §8, §10, §12.

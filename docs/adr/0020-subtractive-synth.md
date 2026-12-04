# ADR-0020: The subtractive synth — a per-track instrument record, published parameters, and a default patch that is 7a's sound

## Status

Proposed (2026-12-04). Details M7b. It builds on ADR-0011 (effects: `const` parameter descriptors, a generated catalog, parameters as commands), ADR-0017 (presets), ADR-0018 (one render protocol, a hashed parity fixture) and ADR-0019 (the note table, the voice pool, and §D: "put the voice *before* the insert chain, publish synth parameters as effect-like parameters on a per-track voice descriptor, not as a new insert kind"). It does not re-open §D.

## Context

- **The voice already exists; its sound is a constant.** `oxidaw_dsp::synth` (ADR-0019 §2, 7a.2) is a PolyBLEP saw or square through a trapezoidal state-variable low-pass into a linear ADSR, 16 voices per `VoicePool`, two pools per track slot (`TrackState::voices` for the arrangement, `TrackState::live` for `CMD_NOTE_ON`). Its parameters are `VoiceParams::DEFAULT`, a "plucky saw lead", and its doc comment says "7b makes these published parameters". Nothing in the document, the shared memory or the UI can change them.
- **Filter coefficients are computed once, at note-on.** `note_on` turns `cutoff_base + cutoff_tracking × f_note` and `resonance` into the SVF's `a1..a3, k` and never touches them again. A filter envelope, or a cutoff knob that moves while a note holds, needs them recomputed during the note.
- **The effect machinery is the template.** `ParamDescriptor` (`effect.rs`) gives each parameter an id, unit, range, scale and default; `tests/catalog.rs` writes `effect-catalog.json`, which `oxidaw-project` validates against and the web app builds `ParamControl` panels from; `CMD_EFFECT_PARAM` addresses a parameter as `instance_slot << 8 | index` with a plain value; `edits.ts` merges a knob drag on `fx:<id>:<param>`.
- **Memory is not free.** The engine is built by value in `oxidaw_init` and is about 260 KB after 7a.2; 2048 `Voice`s (64 slots × 2 pools × 16) are a large share of that, and the 7a.2 notes already had to raise `RUST_MIN_STACK` for debug tests. Every byte added to `Voice` is multiplied by 2048.
- **The parity hash pins 7a's sound.** The fixture's `Keys` track (melody, an 18-note cluster that steals, a muted clip) renders through `VoiceParams::DEFAULT`. Any change to the voice's arithmetic moves the hash, whether or not anyone meant to change the sound.
- **The shared-memory header is full** (ADR-0019 implementation notes), so a new table goes at a constant offset at the end of the block, as the tempo, click and note tables did.

## Options Considered

### A. The synth as an insert effect type.

- **Pro:** zero new plumbing: the effect pool, arena, table, commands, catalog, presets and rack UI all exist.
- **Con:** an insert processes a buffer; a voice is driven by notes, which the effect trait never sees. The synth would have to sit first in the chain, be the only effect that ignores its input, and be impossible to remove without silencing the track. ADR-0019 §D already deferred this for the same reasons. Rejected.

### B. Parameters inside the note table.

- **Pro:** no new table; every note carries its sound, so per-note timbre is free.
- **Con:** a knob turn would rewrite every note record on the track, and a held note would not hear it; the note record grows from 24 bytes to over 100, times 1024 × 2. It conflates the score with the instrument. Rejected.

### C. A per-track instrument record in a new table, parameters as commands. Chosen.

- **Pro:** exactly ADR-0019 §D. One fixed record per track slot, indexed by slot, read on the existing `CMD_ARRANGEMENT_SWAP`; a new `CMD_INSTRUMENT_PARAM` for knob moves between swaps. The descriptor/catalog/`ParamControl` pipeline is reused unchanged, so the UI panel is generated, not hand-built. A `type_id` in the record leaves room for the drum machine (7c) as a second instrument type.
- **Con:** a new layout version (9), a new schema version (10), and one more table in `Layout::of` and `ArrangementSync`. Accepted: each is the same shape as a table that already exists.

### D. A richer voice now (two filters, LFO, mod matrix, unison).

- **Pro:** fewer layout bumps later.
- **Con:** every one of those is per-voice state multiplied by 2048, a larger parameter record, and more of the hash to argue about. None is needed for "the instrument track has a sound you can shape". Deferred; see "Not in this ADR".

## Decision

### 1. The voice: what 7b adds to `oxidaw_dsp::synth`

Signal path per voice, in order:

```
osc1 ─┐
      ├─ mix ─┬─► SVF (LP | BP | HP) ─► × amp env × velocity ─► Σ voices ─► × level ─► track bus
osc2 ─┘       │      ▲ cutoff
sub  ─────────┤      └── base + key track, × 2^(filter env × amount + velocity × vel→cutoff)
noise ────────┘
```

- **Oscillators.** osc1 and osc2 each saw, square or triangle (triangle is PolyBLAMP-corrected, the same polynomial family as the existing `poly_blep`). osc2 is offset by whole semitones (−24..+24) and fine cents (−50..+50). A **sub** oscillator is a square one octave below osc1, its phase derived from osc1's so it costs no extra state. **Noise** is a per-voice `xorshift32`, seeded at note-on from the note (`pitch` and `start_frame` for an arrangement note, the pool's live-note counter for a live one), so it is a pure function of the note stream like everything else.
- **Mix.** `osc mix` crossfades osc1 → osc2 (0 % is osc1 alone); sub and noise are added at their own levels.
- **Filter.** The existing trapezoidal SVF, with its band- and high-pass taps exposed as a mode. Cutoff keeps 7a's formula, `base + key_track × f_note`, then is scaled by `2^(env × amount_oct + velocity × vel_to_cutoff_oct)`, clamped to `[20 Hz, 0.45 × rate]`. Resonance stays a Q (0.5..20, log).
- **Filter envelope.** A second ADSR per voice, linear segments like the amp envelope.
- **Coefficients are recomputed every `CONTROL_INTERVAL` (32) samples**, counted per voice from its note-on, never from block boundaries, so the result stays independent of block size (the 7a.2 test that renders in blocks of 1 to 1000 frames keeps passing and is extended to a patch with a moving filter). 16 voices × one `tanf` per 32 samples per track is well inside the budget the effects set.
- **Pool-level controls** (output level, and the mix levels while a note holds) go through the existing 5 ms `OnePoleSmoother`, so a knob move doesn't zipper.
- **Polyphony stays 16** and the steal rule stays ADR-0019's. Raising it is a separate, hash-visible change.

`Voice` grows by osc2's phase and increment, the filter envelope's stage, level and step, the noise state, the control counter and the note's base cutoff: about 40 bytes, so about 80 KB across 2048 voices. `VoiceParams` (now ~28 `f32`s) moves out of `VoicePool` into `TrackState` and is shared by both of a track's pools, which also means a live key and the arrangement always sound alike. The `RUST_MIN_STACK` value is raised in the same change if the debug tests need it.

### 2. The default patch is 7a's sound, bit for bit

`VoiceParams::DEFAULT` becomes a full patch whose new controls are all neutral (osc mix 0 %, sub 0, noise 0, env amount 0, velocity → cutoff 0, velocity → amp 100 %, level 0 dB), and the voice is written so neutral values are exact identities in `f32` (`x + 0.0`, `x × 1.0`, `powf(2, 0) = 1`), and the coefficients it recomputes every 32 samples equal the ones 7a computed once. **Phase 7b.1 must leave the parity hash unchanged.** That is the regression test that the new voice is a superset of the old one, and it is why envelope curves stay linear in this ADR (an exponential curve would move every existing render).

A v9 document has no instrument field, so it loads with the default patch and sounds as it did. No migration writes anything.

### 3. Descriptors and the catalog

The synth's parameters are `ParamDescriptor`s in a `const` `InstrumentDescriptor { type_id, id: "subtractive", name, params }`, next to the effect descriptors. `tests/catalog.rs` adds an `instruments` array to `effect-catalog.json` (catalog `format` 2), so there is still one generated file with three consumers. Parameter ids are stable, as ADR-0011 §4 requires:

| Group | id | Range | Default |
|---|---|---|---|
| Osc | `osc1Wave`, `osc2Wave` | saw / square / triangle | saw, saw |
| | `osc2Semis` | −24..24 st | 0 |
| | `osc2Cents` | −50..50 ct | 0 |
| | `oscMix` | 0..100 % | 0 |
| | `subLevel`, `noiseLevel` | 0..100 % | 0 |
| Filter | `filterMode` | LP / BP / HP | LP |
| | `cutoff` | 20..20 000 Hz, log | 1200 |
| | `resonance` | 0.5..20, log | 1.2 |
| | `keyTrack` | 0..8 × pitch | 3 |
| | `filterEnvAmount` | −6..6 oct | 0 |
| | `velToCutoff` | 0..4 oct | 0 |
| Filter env | `fAttack`, `fDecay`, `fSustain`, `fRelease` | ms / % | 5 ms, 150 ms, 65 %, 200 ms |
| Amp env | `attack`, `decay`, `sustain`, `release` | 1..10 000 ms log / % | 5 ms, 150 ms, 65 %, 200 ms |
| Output | `velToAmp` | 0..100 % | 100 |
| | `level` | −36..+6 dB | 0 |

That is 24 parameters, more than an effect's 16, so the instrument record has its own `MAX_INSTRUMENT_PARAMS = 32`; `MAX_EFFECT_PARAMS` doesn't move.

### 4. Shared memory: layout 9, an instrument table, one new command

- **Two instrument tables** at the end of the block, after the note tables (`INSTRUMENT_TABLE_OFFSET = 0x36840`), swapped by the same `CMD_ARRANGEMENT_SWAP` and read from table `generation & 1`, like everything else. Each is a 0x40 header and `MAX_TRACKS` 144-byte records indexed by track slot: `{ type_id u32 (0 = none), reserved u32 ×3, params [f32; 32] }`. `SHM_BYTES` becomes `0x3B0C0` (241 856) and `LAYOUT_VERSION` 9.
- **The record's parameters are applied on every swap**, unlike an effect record's, which are read only when an instance is created. There is no instrument state that a parameter reset would destroy (voices keep sounding with the new values), so the table can simply be the document's truth, and the TS side always publishes the model's current values.
- **`CMD_INSTRUMENT_PARAM` (264):** `target_id = track_slot << 8 | param_index`, `value` in the parameter's unit, clamped by the descriptor. This is the knob path between swaps, and the address shape automation (7e) will use for instrument parameters alongside `CMD_EFFECT_PARAM`.
- An instrument track whose record has `type_id` 0 plays the default patch, so an engine fed an old-style table still makes 7a's sound.

### 5. Schema 10

```rust
// oxidaw-project, schema 10
pub struct Track {
    // …every existing field…
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instrument: Option<InstrumentInstance>,
}

pub struct InstrumentInstance {
    #[serde(rename = "type")]
    pub instrument_type: String,      // "subtractive"
    pub params: BTreeMap<String, f64>, // by parameter id, like EffectInstance
}
```

- **Validation:** only an `Instrument` track may have one; the type must be in the catalog; every param id must be known and in range. A missing param means its default, so a later ADR can add parameters without a migration.
- **`migrate_v9_to_v10`** only bumps the version (the field is optional), with a golden `project-v10.json`. The TypeScript mirror in `model.ts` changes in the same commit, as ADR-0019 §1 required for schema 9.
- **A new instrument track is created with the default patch written out**, so the document says what it plays.

### 6. Presets

- **Factory patches** ship as JSON next to the effect presets (`web/src/lib/effects/presets`), validated against the catalog by the existing presets test: the default *Pluck*, plus *Bass*, *Pad*, *Brass* and *Square lead*. They are loaded through the same instrument edit as a knob, so a patch change is one undo step.
- **User instrument presets are out of this ADR.** The server's presets (ADR-0017 §5) are effect chains with `PRESET_SCHEMA_VERSION` 1; adding `instrument` to them is a server and sync change worth its own small follow-up, and nothing here makes it harder.

### 7. UI and undo

- **A "Synth" tab in the bottom panel**, next to the piano roll, for the selected instrument track. Its knobs are `ParamControl`s generated from the catalog, grouped as in §3, with a patch menu (factory patches) at the top. A knob sends `CMD_INSTRUMENT_PARAM` while dragging and the model updates on release; computer-key auditioning keeps working while the tab is open, so a patch can be heard as it's shaped.
- **Undo:** `instrumentEdit(trackId, param, before, after)` merged on `inst:<trackId>:<param>`, the `fx:<id>:<param>` pattern, and `instrumentPatch(trackId, before, after)` for a preset load.

### 8. Parity and the render

`Layout::of` fills the instrument table from `Track.instrument`; `oxidaw-render` gains nothing else. The parity fixture gains a second instrument track with a non-default patch that exercises osc2 detune, sub, noise, a band-pass filter with a filter envelope, and velocity → cutoff. The `Keys` track keeps the default patch, so its contribution is unchanged. `UPDATE_PARITY=1` regenerates the hash once, in its own commit.

## Phases

1. **7b.1 — the voice.** `VoiceParams` grows to the full patch, the second oscillator, sub, noise, filter modes, the filter envelope, per-32-sample coefficients, the descriptors and catalog format 2. Proves §2: **the parity hash does not move.** New unit tests for each control, block-size independence with a moving filter, and the noise seed.
2. **7b.2 — schema 10, layout 9, the render.** `InstrumentInstance` on both sides, `migrate_v9_to_v10`, the instrument table and `CMD_INSTRUMENT_PARAM`, `Layout::of` and `ArrangementSync`, the parity fixture's second synth track and the regenerated hash.
3. **7b.3 — the panel.** The Synth tab, factory patches, the two undo commands, and an e2e that changes a patch and checks the model and the published table.

As in ADR-0019, each phase is green on `cargo test --workspace`, the web suite and the parity e2e before the next starts, and each moves one versioned contract (7b.1 none, 7b.2 schema, layout and hash, 7b.3 none). Because GitHub Actions is currently not running, each phase's PR states the local commands it was verified with.

## Not in this ADR

LFOs and a modulation matrix, mono/legato and glide, unison and detune spread, filter drive or a second filter, oversampling, exponential envelope curves, more than 16 voices, user instrument presets in the account, and a sample-based instrument. Each is additive to this design: new parameters with defaults (no migration), a hash change where the arithmetic moves, and, for per-voice state, a look at the engine's size first.

## Consequences

**Positive:**

- An instrument track gets a sound you can shape, with a panel generated from the same descriptors as the effects, so it looks and behaves like the rest of the app.
- 7a's sound is preserved exactly and verifiably: the unchanged hash in 7b.1 is the proof.
- The instrument record and `CMD_INSTRUMENT_PARAM` give the drum machine (7c) a place to put its kit and automation (7e) an address for instrument parameters.

**Negative:**

- Another round of versioned contracts: schema 10, layout 9 and a new hash, all in 7b.2.
- About 80 KB more engine state, on top of an image that is already copied by value at init; the next per-voice feature should look for a smaller voice (fewer pools, or voices shared across tracks) before it adds more.
- Keeping the default bit-exact constrains the voice's arithmetic (linear envelopes, neutral values that must be exact identities). It is a deliberate cost, and it can be lifted by a later ADR that moves the hash on purpose.
- Applying instrument parameters on every swap differs from how effect records behave; the record docs in `shm.rs` must say so, or the next reader will "fix" it.

## Links

- [ADR-0011](0011-effects.md), [ADR-0017](0017-accounts-and-sync.md), [ADR-0018](0018-offline-export-and-parity.md), [ADR-0019](0019-midi-notes-and-a-piano-roll.md)
- `crates/oxidaw-dsp/src/synth.rs` (the voice), `crates/oxidaw-dsp/src/effect.rs` (`ParamDescriptor`), `crates/oxidaw-engine/src/shm.rs` (`NOTE_TABLE_OFFSET`, `LAYOUT_VERSION`), `crates/oxidaw-engine/src/engine.rs` (`TrackState`, `mix_notes`), `crates/oxidaw-render/src/layout.rs`

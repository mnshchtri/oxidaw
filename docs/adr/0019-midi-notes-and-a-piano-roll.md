# ADR-0019: MIDI notes in the project, an engine voice path, and a piano roll — one note event table both hosts play

## Status

Proposed (2026-09-28); phases 7a.1 and 7a.2 implemented, see "Implementation notes" at the end. Details M7a. It builds on ADR-0008 (TypeScript owns editing, Rust owns the schema), ADR-0009 (tracks are tables in shared memory, clips are records read per block), ADR-0010 (clips are anchored in beats, the engine is frame-only), ADR-0011 (inserts are published chains, commands change parameters), ADR-0013 (clips are non-destructive, one undo step per gesture) and ADR-0018 (one render protocol for both hosts, so anything that sounds must be in `oxidaw-render` too).

M7 as a whole is MIDI, synth, drum machine, piano roll and automation. This is the slice all the note-based ones stand on: the note data, the engine path that plays it, and the piano roll that edits it. The synth (a subtractive voice, 7b), the drum machine (7c), Web MIDI input (7d) and automation (7e) each get their own ADR. Automation is the one that doesn't depend on notes and could go first instead, which is a scheduling choice, not a design one.

## Context

- **The schema already has the two track kinds and refuses them content.** `TrackKind::Instrument` is "a virtual instrument played from MIDI (keyboard, controller, piano roll)" and `TrackKind::DrumMachine` is "a step-sequenced drum machine" (ADR-0008). The hub can add both, the session draws them, the mixer works, and they make no sound: `crates/oxidaw-project/src/lib.rs:564` rejects any clip on a non-audio track, and `layout.rs:92` filters to `TrackKind::Audio` before building tables, so a note has nowhere to live even if it did.
- **The engine has one audio path, and it is a sum of published clips.** `render_chunk` (engine.rs:612) walks the track slots, sums each track's clips at unity into a `bus` through `mix_clip`, adds the monitored input, runs the track's insert chain pre-fader (`process_chain(1 + slot, …)`), then applies the track's gain and pan smoothers and adds it to the master. A voice needs to sum into that same `bus` before the inserts and nothing else changes: no new mixing law, no new fader path, no new metering.
- **The record pattern is established.** `ClipEntry` (shm.rs:418) is a fixed-size record in a double-buffered, track-slot-sorted table; `EffectEntry` (shm.rs:456) is a fixed-size record carrying parameters, an `epoch` for instance identity, and an arena offset. `CMD_ARRANGEMENT_SWAP` publishes a whole table at once. Notes follow `EffectEntry` more closely than `ClipEntry`: they're events, not buffers, and their parameters travel with them.
- **`oxidaw-render` already shares the engine.** `render` (lib.rs:214) builds the tables, writes them into a shm block and calls `Engine::process_block` in a loop. A note table is a new table in `Layout`, not a new render path, and that is the main reason this slice is tractable.
- **The parity test's length comes from the clip table.** `arrangementEnd` (web/src/lib/audio/shared-engine.ts:150) takes the maximum `start + length` over the clip records, and `RenderError::Empty` comes from `layout.end_frame == 0`. A project whose only content is notes has no clips, so on both sides it is currently "nothing to render". Whoever adds the note table has to extend both, or a note-only project exports as silence from one host and an error from the other.
- **The undo stack is per-object, and the edit commands are already keyed by kind.** `edits.ts` has `mergeKey` producers `track:<id>:<field>`, `tempo:<beat>` and `fx:<id>:<param>`, and `clipEdit` (edits.ts:155) filters to audio tracks, snapshots both sides and diffs the JSON. A note command follows that shape with `note:<clip>:<field>` or a whole-clip replace.

## Options Considered

### A. Notes as audio. A piano roll renders to a sample and plays it like any other clip.

- **Pro:** the engine changes not at all; ADR-0018's parity is automatic because it *is* a clip; the drum machine and a sample-based instrument are the same code.
- **Con:** every note edit is a re-render, so a piano roll can't be played while it's being edited, which is the entire point of one; latency between the key and the sound is a re-render; a chord is a re-render. It also silently makes the *edit* the expensive operation, and undo would have to re-render each step. Rejected: it is a workaround that removes the feature.

### B. Notes in the arrangement table, as a clip record without a buffer.

- **Pro:** one table, and `arrangementEnd`, the mixer, metering and the loop all work unchanged.
- **Con:** a note is not a span of a buffer, so `buffer_id`, `source_offset_frames` and the fades have no meaning for it; the fields would have to be overloaded, and every reader of the clip table (including `mix_clip`, `arrangementEnd` and the timeline) would need to know which meaning applies. The auto-crossfade rule (ADR-0016 §3) is about adjacent audio clips and would have to be switched off. Rejected: it saves one table and spends clarity in every consumer.

### C. A separate note event table, per track, with a voice pool in the engine. Chosen.

- **Pro:** `ClipEntry` keeps one meaning; the note record is exactly the fields a note has; the voice path is one new block in `render_chunk` next to `mix_clip`; `oxidaw-render` gets a new table and no new path; automation, the drum machine and MIDI input all reuse the same records.
- **Con:** a second table to swap, a second length rule, a voice allocator whose behaviour has to be deterministic, and a new shared-memory layout version. Accepted: each of those is one table's worth of code, and the layout version is already a deliberate, versioned contract (LAYOUT_VERSION 7, shm.rs:41) that the host checks before starting.

### D. Voices as inserts, so a synth is an effect and notes are a track-level trigger.

- **Pro:** reuses the effect pool, arena and parameter commands exactly; a synth gets a filter, delay and reverb for free.
- **Con:** an insert is per-track and stateless-ish, while a voice is per-note and stateful; ADR-0011's `epoch` scheme means a parameter change that reallocates would restart voices, and a piano roll with 32 notes wants 32 filter instances. The mapping is forced. Deferred, not rejected: **7b should give the instrument track its own insert chain (already exists, `1 + slot`) and put the voice *before* it**, so synth parameters are published as effect-like parameters on a per-track "voice" descriptor, not as a new insert kind. Recorded here so 7b doesn't re-litigate it.

## Decision

### 1. Schema: `schemaVersion` 9, a `notes` array on a new clip kind

`Track.clips` stays `Vec<Clip>`, and `Clip` gains an optional `notes` field. No new track kind, no second clip array, and the existing "clips are in no particular order" rule still holds.

```rust
// oxidaw-project, schema 9
pub struct Note {
    pub id: Uuid,           // stable, for undo and for the UI's keys
    pub pitch: u8,          // 0..=127, MIDI note number
    pub start_beat: f64,    // anchored like a clip (ADR-0010)
    pub length_beats: f64,  // > 0
    pub velocity: f32,      // 0..=1
}

pub struct Clip {
    // …every existing field…
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<Note>,
}
```

The pattern is `migrate_v5_to_v6`'s (`lib.rs:364`): an optional field with `#[serde(default, skip_serializing_if)]`, a v8→v9 migration that needs no key at all, and a golden fixture `project-v9.json` pinning the new shape. `notes` is a field rather than a `NoteClip` enum because an enum would give up the `asset_id`-bearing struct the eighteen `kind === 'audio'` readers in `web/src` and `layout.rs:92` rely on.

- **`asset_id` becomes optional on a note clip.** A clip with notes has no asset, and a clip with an asset has no notes, and the schema says so: validation at `lib.rs:564` stops rejecting non-audio tracks and instead enforces `notes.is_empty() || asset_id.is_none()`-style exclusivity, plus the existing rules that don't apply to notes (offset, fades, the asset's length) skipped when there are none.
- **Validation** gains: pitch ≤ 127, `length_beats > 0`, velocity in 0..=1, unique note ids, and `start_beat >= 0`. Nothing bounds how many notes may overlap: a dense chord is a legitimate document, and the only limit is the voice pool, which is a rendering concern rather than a validation one.
- **The Rust and TypeScript mirrors stay hand-written in step**, as they are today, and `model.ts:396` changes with `lib.rs:564`. Both sides' existing "clip on an instrument track" negative test has to be updated in the same change, or it will pass for the wrong reason — the schema-side rule it tested no longer exists.

### 2. Engine: a note table, a voice pool, and one new block in `render_chunk`

- **A note table per track slot**, double-buffered like the arrangement, `NoteEntry` = `{ track_slot, note_id, pitch, velocity, start_frame, length_frames }`, sorted by `track_slot` then `start_frame`, `MAX_NOTES` sized (1024, matching `MAX_CLIPS`). `shm.rs` gains a `note_table_offset` in the header and `LAYOUT_VERSION` goes to 8; `oxidaw_init` refuses a mismatch, as it does today.
- **A voice per track slot, 16 voices**, allocated by a rule that is a pure function of the note stream: a free voice if there is one, otherwise the voice whose note ends earliest, ties broken by lowest voice index. No wall-clock, no randomness, no dependence on the block size — the same allocation on every block in both hosts, which is what makes the render bit-identical.
- **The voice** is a subtractive oscillator, resonant filter and amp envelope. What `oxidaw-dsp` already has is a phase accumulator and smoother split (`osc.rs` is M1's sine test tone), an `Lfo`, and a general `Biquad::design(FilterKind, …)` (`biquad.rs:53`) that a filter reuses; what it does not have is a band-limited musical oscillator, an ADSR, or anything that allocates and releases voices. Those are new modules, and 7b chooses the exact topology and parameter set. 7a needs a voice that *sounds like something* and is deterministic, so the piano roll is playable on day one. `envelope.rs` is an amplitude *follower* for the dynamics effects, not an ADSR, so it is not reused here.
- **Placement in `render_chunk`:** inside the existing `if rolling` block, right after the clip loop and before `mix_input`, so a note sums into the same pre-fader `bus` the clips do and then gets the track's inserts, gain, pan and metering for free. Nothing in the mix law changes.
- **A note's length stops the engine at its end,** the way a clip does: `end_frame` counts the last note's `start + length`, so a project with only notes has a length and `RenderError::Empty` no longer fires for it. `shared-engine.ts`'s `arrangementEnd` is extended to read the note table too, which is the browser half of the same rule.

### 3. Piano roll

- A bottom panel over the selected track, one octave-and-a-bit visible by default, scroll and zoom in beats, drag to move, drag edges to resize, a velocity lane under it, and the same `Cmd/Ctrl+Z` undo as everything else. One undo step per gesture, matching ADR-0013.
- **It edits a document; it does not talk to the engine.** Notes go into the project model, autosave publishes them, and the engine sees them on the next table swap. Live preview while dragging comes from the note table swap, not from a separate path, so what you see is what the render will produce.
- **Auditioning a key** goes through a new `CMD_NOTE_ON`/`CMD_NOTE_OFF` pair rather than a "preview note" path, so the piano roll, Web MIDI and a future drum-machine audition all produce the same voice behaviour.

### 4. Parity and the render

`Layout::of` stops filtering to `TrackKind::Audio` and builds a note table alongside the clip table; nothing else in `oxidaw-render` changes, because it already drives the shared engine. The parity fixture gains a note track and a drum machine, `UPDATE_PARITY=1` regenerates the hash once, deliberately and in its own commit, and the existing audio-only assertions in that test are kept so a regression in the old path is still visible.

### 5. Sync, undo and the project shell

- **Sync:** the document is uploaded whole, so notes ride along with no account or endpoint change. A 32-bar four-part piano roll is a few kB of JSON against an 8 MiB limit.
- **Undo:** `noteEdit(clipId, before, after)` in the `edits.ts` style, merged on a `note:<clipId>` key so a drag is one step.
- **Recording MIDI is explicitly out of this ADR** (7d), like punch recording was out of ADR-0013. The schema does not need a change for it: a recorded note list is notes.
- **Automation stays out** (7e), though the note table is the natural first thing to automate eventually, and the fixed-size record makes per-note parameters possible.

## Phases

1. **7a.1 — schema 9 and the mirrors.** `Note` on both sides, the `asset_id` change, validation, `migrate_v8_to_v9`, `project-v9.json`, the undo command, and the eighteen `kind === 'audio'` readers audited for which of them should now include instrument tracks.
2. **7a.2 — the engine.** Note table, `LAYOUT_VERSION` 8, the voice pool and the first voice, `end_frame`, the render's `Layout`, the parity fixture's note track and the regenerated hash.
3. **7a.3 — the piano roll.** The panel, the gestures, auditioning, and the track view for a note clip.

Each phase is green on `cargo test --workspace`, the web suite and the parity e2e before the next starts, and each bumps only one of the three version numbers it needs to (schema, layout, parity hash) so review can see which one moved and why.

## Consequences

**Positive:**

- The two track kinds the session has been able to create since ADR-0008 can finally make a sound, and the schema that describes them exists in one place.
- The synth, the drum machine and MIDI input all become "what plays a note" questions instead of "how does a note get into the engine" questions.
- Parity is preserved by construction: the render already drives the same engine, so the server export of a piano roll is the browser's export.

**Negative:**

- A third versioned contract moves for this milestone (schema 9, layout 8, and the parity hash), and the shared-memory header is the one the host must check before it starts.
- The voice allocator is a behavioural contract, not just code: a change to its rule changes every render, and the parity hash is the only thing that will say so.
- A fixed 16-voice pool means a 32-note chord on one track is not playable, and the overflow rule (steal the earliest-ending voice) is audible. 7b may raise it; that is a deliberate, hash-visible change.
- Piano-roll editing is a new large surface with its own gestures, and gestures are where the bugs in ADR-0013 and ADR-0016 lived.
- Notes in the document make documents grow, and the autosave debounce is now serialising a large array on every drag gesture. The undo snapshot diff in `clipEdit` is already O(all clips) and this makes it worse.

## Links

- [ADR-0008](0008-project-sessions-local-persistence.md), [ADR-0009](0009-audio-tracks.md), [ADR-0010](0010-tempo-map.md), [ADR-0011](0011-effects.md), [ADR-0013](0013-clip-editing.md), [ADR-0016](0016-fades-crossfades-clip-gain.md), [ADR-0018](0018-offline-export-and-parity.md)
- `crates/oxidaw-project/src/lib.rs:564` (the rule this replaces), `crates/oxidaw-engine/src/engine.rs:612` (where the voice sums in), `crates/oxidaw-engine/src/shm.rs:41` (`LAYOUT_VERSION`), `crates/oxidaw-render/src/layout.rs:92` (the audio-only filter)

## Implementation notes

**7a.1** (schema 9, the `Note` mirrors, `noteEdit`) landed first. **7a.2** (this section) landed the engine half. Where it differs from the text above:

- **No header field for the note table's offset.** §2 says `shm.rs` gains a `note_table_offset` in the header. The header (`0x0000`–`0x003F`) is already full, so the note tables sit at the end of the block at a constant offset (`0x2A7C0`), like the tempo and click tables. `SHM_BYTES` is now `223296` (`0x36840`) and `LAYOUT_VERSION` is 8.
- **The note table is swapped by `CMD_ARRANGEMENT_SWAP`, not by a command of its own.** Clips, effects, tempo, click grid and notes are all read from table `generation & 1`, so a clip and the notes beside it can never be out of step, and the TS side keeps one acknowledged-generation handshake.
- **The voice's filter is a trapezoidal state-variable filter, not a `Biquad`.** §2 suggested reusing `Biquad::design`. A voice carries its own filter state, there are 16 per track slot (1024 in all), and `StereoBiquad`'s `f64` state and coefficients would add roughly 100 KB to the engine image, which is already about 200 KB and is built by value in `oxidaw_init`. The SVF costs two `f32`s of state per voice. `oxidaw_dsp::synth::VoicePool` also holds the allocation rule.
- **`note_id` is the note's position in the table.** The project's note ids are UUIDs and the engine has no use for one (allocation never reads it); the record carries the position so a debugger can find the note.
- **Voices are triggered and released per frame, from the note table alone.** `oxidaw_engine::engine::mix_notes` starts a note on `start_frame` and releases it on `start_frame + length_frames`, deciding frame by frame, so the output is the same for any block size (a test renders the same notes in blocks of 1 to 1000 frames and compares). A seek, a loop wrap or a stop releases the voices (they ring out through their 0.2 s release); a new table makes each track find its next note again but leaves sounding voices alone.
- **A band-limited saw is exactly 0 on its first sample**, so a note's first audible frame is the one after its start. Tests assert that rather than a non-zero first sample.
- **The unit tests need a bigger stack.** `SHM_BYTES` grew by 49 KB and the engine by about 60 KB, and a debug build of a test copies both by value; `.cargo/config.toml` sets `RUST_MIN_STACK` for `cargo test`.
- **Muted note clips play nothing**, like muted audio clips, in both `ArrangementSync` and `Layout::of`.
- **Instrument tracks take engine slots** (in project order, with audio tracks), so they get a mixer strip, a meter and an insert chain in the engine; the UI side of that landed in 7a.3.
- **Drum machine tracks get no slot yet** (7c).
- **The parity fixture's `Keys` track** now plays a melody, an 18-note cluster (more than 16 voices, so stealing is in the hash) and a muted clip, and the fixture is schema 9. The audio-only part rendered to the old hash until the fixture changed.

**7a.3** landed the piano roll and auditioning, so a note can finally be written in the UI. What it does, and where it differs from the text above:

- **Live notes are two commands, `CMD_NOTE_ON` (262) and `CMD_NOTE_OFF` (263), with no layout version bump.** They add no offset and no size, and an older engine ignores unknown tags (§10.5), so v8 stays v8. `NOTE_ON`'s `target_id` is the track slot and its `value` is `pitch + velocity * 0.99` (the whole part is the pitch, the fraction the velocity), because a command carries one `f32`; `NOTE_OFF`'s `value` is the pitch to release. Each track has a second `VoicePool` (`TrackState::live`) for them, so a stop or a seek never cuts a held key, a live key never steals an arrangement voice, and a render, which never sends these commands, is untouched: the parity hash did not change. Live notes sound whether or not the transport runs. The MessagePort fallback has no voices, so there `noteOn`/`noteOff` do nothing.
- **A note clip can't be empty, so a new one is created with its first note** (middle C, a beat long, at the start of the bar). Double-click an instrument track's lane to make one; it opens in the panel. `pianoRollEdit` (in `edits.ts`) is the piano roll's edit: like `noteEdit` it rewrites a copy of the notes, but it also widens the clip, never shrinking it, to the whole beats that hold the notes (a note dragged past the clip's end takes the clip with it), and when a change leaves no notes it deletes the clip, which undo brings back with its notes. `noteEdit` stays for callers that only change notes inside a clip.
- **One undo step per gesture comes from a draft, not from merge keys.** The panel keeps the gesture as a `NoteDrag` (move, resize, create, velocity), draws `applyDrag(notes, drag)` while the pointer is down, and pushes one edit on release, the way the timeline's own drags work. A press on a note that never moves is a click and pushes nothing.
- **The grid is the roll's own (1/4 to 1/32 of a beat), not `TempoMap.snapBeat`.** The tempo map's grid is the meter's denominator note, which is too coarse for notes. The toolbar's Snap button (and holding Alt) still turns snapping off, and the beat/bar lines are the tempo map's.
- **Computer keys play the instrument only while the panel has focus** (A–L the white keys, W E T Y U O the black ones, Z and X for the octave), because S, G, L and others are session shortcuts. The panel's handler runs first, in the capture phase, only for events inside it, and Delete there means notes, not the clip.
- **Note clips took part in Delete and Mute first; move, trim, split, duplicate and copy followed (see below).** `removeClips` and `setClipsMuted` now cover every track kind. The other clip edits move or cut a clip by frames and would leave its notes behind, so they still skip note clips; carrying the notes with them is the first thing to add next.
- **The insert rack was already reachable for instrument tracks** (the FX button isn't gated on the track kind), so the piano-roll change is that the channel strip now has a meter for them.
- **The timeline draws a note clip as a box with a miniature of its notes** (`NoteClip.svelte`), selectable and openable (double-click or Enter) and dragged to move or trim (see Timeline editing of note clips below). It keeps `data-testid="clip"` with `data-note-clip` so the marquee and the lane's pointer rules treat it like any clip; the parity e2e's wait for assets selects audio clips only.
- **Not done:** the synth's parameters (7b), step sequencing (7c), Web MIDI (7d), automation (7e), a piano-roll marquee and copy/paste of notes, and listening to a note in a real browser tab in CI (the e2e checks the key lights and the model; the sound itself is covered by the engine's unit tests).

### Timeline editing of note clips

Note clips now take part in every clip edit in the timeline. Notes are anchored on the track's timeline (§1), not relative to their clip, so each edit that changes where a clip is, or what part of the song it covers, carries or crops its notes:

- **Move** (drag, with snap) shifts the notes by the clip's beat delta, so a note keeps its place in the clip. A note clip moves among the instrument tracks and never onto an audio track (an audio clip likewise only among audio tracks); in a mixed selection each clip moves among its own kind, and the track delta is clamped by the kind with the least room. A clip keeps its length in *beats* across a tempo change, so its frame length is recomputed at the new position. Lanes are an audio clip's alone. Nothing starts before beat 0, notes included.
- **Trim** (drag either edge) crops the notes to what is left: a note that ends before the new start, or starts after the new end, is removed, and one that crosses the edge is shortened and keeps its pitch and velocity. Growing a clip only widens its region, since there is nothing past the notes to reveal. A trim stops `MIN_NOTE_CROP_BEATS` (a sixteenth of a beat) short of the last note it would leave, so a note clip never ends up with no notes (§1) and a drag past the last note simply holds there.
- **Split** (at the playhead or from the clip's menu) cuts a note that crosses the cut into two, the left part keeping its id. A split that would leave either side without a note is refused, as is one within `MIN_CLIP_FRAMES` of a clip's edge.
- **Duplicate, copy, cut and paste** copy the clip with its notes under new ids (note ids are unique in the document) and shifted to the new position. Paste puts a note clip back on an instrument track: on its own track, or, with a target track, stacked down from it among the instrument tracks; a target of another kind leaves a note clip on its own track.
- **Delete and mute** were already covered. Rename, fades, gain and take lanes remain audio-clip features.

The edits are `moveClips`, `trimClipStart`/`trimClipEnd`, `splitClips`, `duplicateClips` and `pasteClips` in `edits.ts`, now with scope `'clips'` (audio and instrument tracks) so each is one undo step with the others' stacking order untouched. `NoteClip.svelte` reports the pressed zone (move or an edge) the way `Clip.svelte` does, and the timeline's drag machinery is shared.

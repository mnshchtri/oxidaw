# ADR-0016: Fades, crossfades and clip gain — per-record gain and fades in the engine, crossfades derived from the stack, in-app clipboard, marquee selection

## Status
Accepted (2026-09-26). Details phase E2 of [ADR-0013](0013-clip-editing.md) §6. That section asked for an amendment to ADR-0013; this is a separate ADR instead, as R3 got ADR-0015, because it changes the engine layout and the schema. It builds on ADR-0010 (beats and frames), ADR-0013 (latest clip on top, visible spans, one undo step per gesture) and ADR-0015 (take lanes, comping, layout v6, schema v7). The loop region E2 used to list was done in R3a.

## Context

- **What plays is a list of spans.** `ArrangementSync` turns each track's stacked clips into visible spans (`visible-spans.ts`) and publishes one 32-byte clip record per span (ARCHITECTURE §10.7). The engine's `mix_clip` copies each span into the track bus, applying no gain.
- **Every edge is a hard cut.** This covers comp edges, the start and end of a clip that covers another, and a clip cut in the middle of a waveform. ADR-0013 and ADR-0015 both left their clicks to E2.
- **The clip record has 12 reserved bytes** (`+0x14`..`+0x20`), which are zero today. The layout is v6 and the schema is v7.
- **M6's offline renderer** (`oxidaw-render`, still a stub) will run the same engine code natively, and its parity test compares that output with the browser's. So anything that shapes the sound has to happen in the engine, from the published records, and has to produce the same numbers in wasm and natively.
- **The selection is a set of clip ids** (`selection.svelte.ts`). It's changed by click, Shift-click and Ctrl-click. Dragging on empty space on a track's own row does nothing. On a take lane, the same drag comps (ADR-0015, amendment R3b-4).
- **Duplicate (Ctrl/Cmd+D) already exists** (E1). It places copies right after the selection, on the same tracks.

## Options Considered

**1. Where fades and gain are applied**

1. **Bake them into the audio:** write a processed copy of the asset. Every fade drag would mean writing a file, it isn't reversible, and it uses more memory.
2. **Scale the samples on the main thread** before uploading. Same problems, and the result would differ from the render.
3. **In the engine, per clip record:** gain and fade lengths go in the record's reserved bytes, and `mix_clip` applies them sample by sample. **Chosen.** It's sample-accurate, needs no allocation, needs no new command, and the render runs the same code. The record size, the tables and the offsets don't change. Only the version goes up (v7).

**2. How a crossfade is described**

1. **Stored crossfade objects** in the project, each linking two clips. They would have to be kept right after every move, trim, comp and undo, and a comp edit would make several of them.
2. **Derived from the stack at publish time,** like visible spans. Where a playing span meets another one, the lower clip's audio is extended under the upper clip and the two are faded against each other. The only stored state is each clip's own fade lengths. **Chosen.** Comps, moves and undo get crossfades without any extra step, and there's nothing that can go stale.

**Where the crossfade sits relative to the edge:**

1. **Centred on the edge.** The upper clip would need audio from before its own start, which a clip only has if its `offsetFrames` leaves some.
2. **Inside the upper clip.** The lower clip carries on under the upper one for the crossfade's length. The lower clip always has that audio, because it's the one being covered. **Chosen.** The upper clip reaches full level a crossfade-length after its edge. With the default of 10 ms, you can't hear that.

**3. Fade curve**

1. **Linear.** Cheap. Two uncorrelated takes crossfaded linearly dip by about 3 dB in the middle.
2. **Equal power** (`sin(π/2·x)` in, `cos` out). Loudness stays constant across a crossfade between different takes. Material that's the same on both sides (the same file, overlapping itself) rises by up to 3 dB. **Chosen**, for fades and crossfades alike, because comping different takes is the main case. The curve is a fixed polynomial in `oxidaw-dsp`, not `f32::sin`, so wasm and native produce the same bits. Choosing a curve per fade is not in scope.

**4. Copy and paste**

1. **The system clipboard** (`navigator.clipboard`). A clip only means something with its project's assets, so pasting it into another project or another app gives nothing useful. The async permission prompts would only add friction.
2. **An in-app clipboard**, in memory and per tab, that is cleared when a different project opens. **Chosen.**

## Decision

### 1. Clip fields (schema v8)

- `Clip.fadeInFrames` and `Clip.fadeOutFrames`: integers, ≥ 0, default 0. They're in frames, like `lengthFrames`, so a fade keeps its length in seconds through tempo edits, just as the clip does.
- `Clip.gainDb`: default 0, range `CLIP_GAIN_RANGE_DB = [-60, 12]`. As with track volume, the bottom of the range means −∞.
- **Validation:** `fadeInFrames + fadeOutFrames ≤ lengthFrames`.
- **How edits treat them:**
  - A move keeps the fades.
  - A trim keeps each fade's length, clamping it to fit the new length. The fade-out is shortened first when the edge moves past it.
  - A split gives the left piece the fade-in and the right piece the fade-out. The new inner edges get 0.
  - Comping (a split, then bring to top) follows the same rule.
  - Duplicate and paste copy all three fields.
- **Migration from v7 to v8,** in TypeScript and Rust: add `fadeInFrames: 0`, `fadeOutFrames: 0` and `gainDb: 0` to every clip. There's a new fixture, `project-v8.json`.

### 2. Clip record (layout v7)

- The reserved bytes become:
  - `+0x14 gain f32` (linear);
  - `+0x18 fade_in_frames u32`;
  - `+0x1C fade_out_frames u32`.

  The record stays 32 B, and nothing moves.
- **The fades are measured from the record's own edges,** not the clip's. At frame offset `p` into a record of length `L`, the sample is multiplied by `gain × in(p) × out(p)`, where:
  - `in(p) = curve(p / fade_in)` while `p < fade_in`, and 1 after that;
  - `out(p) = curve((L − p) / fade_out)` while `L − p < fade_out`, and 1 before that;
  - `curve(x) ≈ sin(π/2·x)`.

  With these definitions, a fade-out of `X` and a fade-in of `X` over the same frames sum to constant power exactly (up to the polynomial's error of about 1e-4).
- **`mix_clip`:**
  - It has a fast path for the part of a block outside both fades, where each sample only has to be multiplied by `gain`.
  - A mono source gets `gain × mono_gain`.
  - The engine clamps `fade_in + fade_out` to `L` itself, so a bad table still can't read out of bounds or divide by zero.
- `ClipEntry` gets a hand-written `Default` with `gain: 1.0`, so zeroed test records aren't silently muted. The UI always writes all three fields.
- The version goes to 7. The wasm is rebuilt. ARCHITECTURE §10.7, `layout.ts` and `SharedEngine.writeArrangement` are updated along with the code.
- **Gain isn't smoothed.** A new value applies from the swap. Dragging a clip's gain during playback therefore changes it in steps, one per publish (at most one per animation frame). This is the same as an edit to a clip's position.

### 3. Playback spans and automatic crossfades

`visibleSpans` stays as it is, because the UI uses it to show what plays. A new function, `playbackSpans(stacked, autoFrames)`, builds on it. It returns, for each clip, records of the form `{ start, end, fadeIn, fadeOut }`:

- **A span edge that is the clip's own edge** gets the clip's own fade there, clamped to the span. Against silence, that's the only fade. A clip with fades of 0 still starts and ends hard, as it does today.
- **A span edge where another playing span meets it** is a crossfade. The two spans belong to an upper clip `U` (newer) and a lower clip `D`:
  - Its length is `X = max(U's fade at that edge, autoFrames)`.
  - `X` is clamped to half of `U`'s span, and to the audio `D` has on the far side of the edge (`D`'s own extent, covered or not).
  - `U`'s span gets a fade of `X` at that edge.
  - `D`'s span is extended `X` frames into `U`'s span and gets a fade of `X` at its extended edge. So the crossfade is entirely inside `U`, as chosen in Options §2.
  - Together, a fade on a clip that lies over another clip becomes a crossfade of that length. A comp edge gets the default.
  - If `X` comes out below 1 frame, the edge is a hard cut.
- **The default is `autoFrames = round(0.010 × sampleRate)`,** 10 ms, as in REAPER. It isn't a setting in E2.
- **Muted clips** neither play nor hide anything, as before.
- **While a punch take records,** the hole left in the region (ADR-0015 §3) counts as a clip with no audio. Clips under it are extended a crossfade into the hole and fade out there, so punch-in doesn't click.
- **A fade that's covered is lost.** Say a lower clip's own fade-in is partly covered by a newer clip. Then the part that plays starts with the crossfade at the covering clip's edge, not partway through its own fade. Records only know their own edges; see Consequences.
- `ArrangementSync` publishes one record per playback span:
  - `gain` is `dbToLinear(clip.gainDb)`, or 0 at the bottom of the range;
  - `source_offset_frames` follows the (possibly extended) span start.

  Extended spans can overlap on one track. The engine adds records together, so the overlap is the crossfade.

### 4. Fade and gain handles

- **Fade handles:**
  - Each clip has a small square handle in the top-left and top-right corners of its body (inside the name strip, on track rows and take lanes).
  - Dragging one horizontally sets that fade's length. Fades don't snap.
  - The fade is drawn as a shaded curve over the waveform.
  - One undo step per drag ("Fade in", "Fade out"). Escape cancels.
- **Gain handle:**
  - A handle at the top centre of the body. Dragging it vertically changes the gain (0.25 dB per pixel, or 0.05 dB with Shift).
  - While dragging, a tooltip shows the value. When the gain isn't 0 dB, the name strip shows it (for example "+3.0 dB").
  - The waveform is drawn scaled by the gain.
  - If the clip is selected, every selected clip changes by the same number of dB, clamped to the range. That matches how a move applies to the whole selection.
  - One undo step per drag.
- **Context menu:** "Remove fades" and "Reset gain" work on the selection.
- **Crossfades aren't drawn.** A 10 ms crossfade is under a pixel at normal zoom. A longer one shows up as the upper clip's fade curve over the lower clip.
- **Locked while recording,** like the rest of E1's editing.

### 5. Copy, cut and paste

- **Ctrl/Cmd+C** copies the selected clips into an in-app clipboard. For each clip it keeps:
  - its track id;
  - its start in beats, relative to the earliest selected clip;
  - `assetId`, `offsetFrames`, `lengthFrames`;
  - its name, mute state, fades and gain.

  The clipboard is in memory, per tab, and cleared when another project opens.
- **Ctrl/Cmd+X** copies, then deletes the clips. That's one undo step ("Cut N clips").
- **Ctrl/Cmd+V** pastes at the playhead, onto the tracks the clips were copied from:
  - The earliest clip lands on the playhead's beat.
  - A track that no longer exists (or isn't an audio track) loses its clips. The paste reports how many were skipped.
- **"Paste here"** in the context menu of an empty track row or lane pastes at the pointer (snapped, with Alt to bypass). The first copied track goes onto this track, and the other copied tracks follow in their original order onto the audio tracks below it. Any that run past the last audio track are skipped and reported. This is how clips move to other tracks, and it fills the gap ADR-0013 §5 left for Paste.
- **Pasted clips:**
  - They get new ids and share their assets, like Duplicate.
  - They go on top, on the lowest free lane, like new takes (ADR-0015, amendment R3b-3).
  - They become the selection.
  - A paste is one undo step ("Paste N clips").
- Shortcuts are ignored while typing in a text field, as `SessionView` already does. They're disabled while recording.

### 6. Marquee selection

- **Starting:** press on empty space in a track's own row and drag more than 4 px. That draws a rectangle.
  - It can extend over any track row and take lane.
  - Every clip whose box it touches is selected, and the selection updates live.
  - Release keeps the selection. Escape restores the one from before the drag.
- **Modifiers:** with Shift, Ctrl or Cmd held at the press, the rectangle's clips are added to the existing selection.
- **A plain click** on empty space still clears the selection, as it does today.
- **Take lanes:** dragging on empty take-lane space still comps (ADR-0015, amendment R3b-4). So a marquee can't start on a take lane, but it can cross one.
- **Not undoable,** like every selection change so far. No auto-scroll at the timeline's edge in E2 (clip drags don't have it either).

### 7. Delivery in two phases, one PR each

| Phase | Contents |
|---|---|
| **E2a — fades, crossfades, gain** | §1–§4: schema v8, layout v7, the fade curve in `oxidaw-dsp`, gain and fades in `mix_clip`, `playbackSpans` and publishing, fade and gain handles, drawing, menu items. |
| **E2b — clipboard and marquee** | §5–§6: copy, cut, paste at the playhead and "Paste here", marquee selection. UI only. |

Each phase ends green and is reported before the next starts.

### 8. Tests

- **Rust:**
  - `curve(0) = 0`, `curve(1) = 1`, and it's monotonic;
  - `curve(x)² + curve(1 − x)² = 1` within 2e-4;
  - `mix_clip` with gain alone is bit-exact against `gain × sample`, and with gain 1 and no fades it's bit-exact against v6's output;
  - fade values at chosen frames, including fades that cross a block boundary and a record that starts mid-block;
  - mono and stereo sources;
  - overlong fades are clamped and never read out of bounds;
  - the schema migration from v7 to v8, validation of fade sums and the gain range.
- **TypeScript unit:**
  - `playbackSpans` for:
    - a clip over the middle of another (two crossfades inside it);
    - a comp (three takes);
    - a user fade over a lower clip (crossfade of that length);
    - clamping to half the upper span and to the lower clip's audio;
    - a clip against silence (own fades only);
    - a muted clip;
    - the punch hole;
  - publishing gain and fades, including the −∞ bottom;
  - edits for fades and gain: set, trim clamping, split, comp, one undo step;
  - migration from v7 to v8;
  - the clipboard: copy, cut, paste at the playhead, "Paste here" track mapping, missing tracks skipped, lanes;
  - marquee hit-testing.
- **Playwright:**
  - dragging a fade handle sets a fade (checked through a `data-` attribute), and one Undo removes it;
  - dragging the gain handle shows the dB in the name strip;
  - copy, then paste at a new playhead position, gives a clip there;
  - cut, then "Paste here" on another track moves it;
  - a marquee over two clips on two tracks selects both, and Escape restores the selection.

### 9. Explicitly not in scope

- Fade curve shapes per fade (S-curve, exponential, linear).
- Editable crossfades as their own objects, crossfade length as a setting, or switching automatic crossfades off.
- Automatic short de-click fades at edges against silence.
- A crossfade at the loop wrap. The loop point stays a hard cut.
- Gain envelopes or automation within a clip (M5 automation).
- Pasting between projects, or through the system clipboard.
- Time-range (bar-range) selection and range editing.
- Auto-scrolling during a drag.

## Consequences

- **Good:**
  - Comp edges, overlaps and punch-in stop clicking without any new state in the project.
  - The engine change is local: three words per record and a multiply in `mix_clip`.
  - `oxidaw-render` gets fades and gain for free once it publishes the same records.
- **Layout v7:** the record size is unchanged. `mix_clip` does a multiply per sample, which is cheap next to the effects.
- **Schema v8:** three clip fields, strict extension with a migration.
- **M6 needs `playbackSpans` in Rust.** The render builds records from the project, so the span and crossfade rules have to be ported to Rust and tested against the TypeScript version on shared fixtures. That is added to M6's checklist in MILESTONES.
- **Equal power everywhere:** crossfading a clip into itself, or into the same material shifted slightly, rises by up to 3 dB over 10 ms. That's inaudible at the default length and audible on long user crossfades between identical material. Curve choice would fix it later.
- **Covered fades are lost** (§3). Keeping them would need a fade phase per record, which doesn't fit in 12 bytes without a bigger record, and so a layout that moves. It's rare and only affects fades that are already under another clip.
- **Unsmoothed gain changes** step once per publish while dragging during playback.
- **Deviation:** ADR-0013 §6 asked for an amendment to ADR-0013. This is a new ADR, and ADR-0013 §6 now points to it.

## Amendments during E2a (2026-09-26)

- **§4, the gain tooltip:** there is no separate tooltip. While the gain handle is dragged, the name strip of every clip being changed shows the live value, even at 0 dB. The value was going to be shown there anyway, and a floating tooltip would cover the waveform being adjusted.
- **§4, where the fade handles sit:** a handle starts in its top corner, just inside the trim edge, and then sits at the end of its fade. That way it's grabbed where the fade ends, as in Logic and Ableton. A fade handle never crosses the clip's middle, so the two can't overlap.
- **§4, visibility:** the handles show only while the pointer is over a clip or the clip is selected, and clips narrower than 40 px have none. Otherwise a row of short clips would be all handles, and a narrow clip's handles would cover its trim edges.
- **§8, the gain test:** "bit-exact against `gain × sample`" can't hold through the track's volume and pan stage, which isn't bit-exact itself. The engine test compares within float tolerance. The check that gain 1 with no fades changes nothing is covered by the existing `mix_clip` tests, which kept their exact expectations.

## Amendments during E2b (2026-09-26)

- **§5, undo labels:** "Cut clip(s)" and "Paste clip(s)", without the count. That matches the existing "Delete clips" and "Duplicate clips".
- **§5, the clip menu:** it also has Copy and Cut, with their shortcuts shown, so the clipboard can be found without knowing the keys. "Paste here" is on the menu of empty space in a track row or take lane, as specified.
- **§5, what's skipped:** a copied clip is also skipped if its asset is no longer in the project. That can't happen today, since assets are never removed, but paste doesn't rely on it.
- **§5, "Paste here" mapping:** the copied tracks fill consecutive audio tracks from the one clicked. Gaps between the copied tracks aren't kept.

## Links

- ADR-0010 (beats and frames), ADR-0013 §2, §5 and §6 (visible spans, context menu, E2), ADR-0015 §3 and §4 (punch hole, lanes, comping), ARCHITECTURE §10.7 (clip record).
- REAPER (10 ms default auto-crossfade), Studio One (gain handle at the top centre of an event), Ableton Live and Logic (fade handles in the clip corners), for comparison.

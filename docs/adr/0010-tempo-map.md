# ADR-0010: Tempo map — musical clip positions, schema v3, time-linear timeline

## Status
Accepted. Completes the M2 "tempo map" item (`docs/MILESTONES.md`). Builds on [ADR-0008](0008-project-sessions-local-persistence.md) (the model is edited in TypeScript, and Rust owns the schema) and [ADR-0009](0009-audio-tracks.md) (clips, arrangement sync, layout v2).

## Context

What exists today:

- **One tempo and one time signature per project** (`tempoBpm`, `timeSignature`). Tempo is quarter-note BPM (`secondsPerBar` in `model.ts`).
- **Clips are positioned in frames** (`startFrame`, `offsetFrames` and `lengthFrames`, at the project rate). Changing the tempo moves the grid underneath the clips, so a loop that started on bar 5 no longer does.
- **The timeline is bar-linear.** Every bar is 120 px wide, and the grid is a repeating CSS gradient. That only works because every bar has the same length.
- **The engine has no idea of tempo.** It plays clips at frame positions from the arrangement tables. Nothing in the audio thread needs tempo yet: there's no metronome, no tempo-synced effect and no MIDI.
- **Bars.beats readout, snapping and bar-count math** all assume one tempo and one signature.

A tempo map means the tempo, and the time signature, can change along the song. Doing that raises five questions:

1. **What does a clip hold on to when the tempo changes: its time, or its bar?**
2. **What is the timeline's x-axis: time or beats?**
3. **What unit are musical positions stored in?**
4. **Does the engine need the map?**
5. **Where does the conversion math live,** given that M6's native renderer must place clips exactly where the browser does?

## Options Considered

**1. Clip anchoring**

- **A. Clips stay in frames (absolute time).** A tempo edit moves the grid, not the audio. Simple, and right for film work (SMPTE lock). But for a loop-based DAW it defeats the point: change 120 → 100 BPM and every clip drifts off its bar.
- **B. Clips are anchored in beats (musical time).** A tempo edit moves clip *starts* so they stay on their beat. **Chosen.** This is the default for audio regions in Logic and BandLab. MIDI clips (M7) have to be musical anyway, so there's one model for both. The clip's *content* (offset, length) stays in frames, because the audio isn't time-stretched: it plays at the speed it was recorded.

**2. Timeline x-axis**

- **A. Beat-linear** (every beat the same width). The grid stays trivial, but an audio clip's width then depends on the tempo under it. A clip spanning a tempo change would have to be drawn warped.
- **B. Time-linear** (fixed px per second; bars get narrower as the tempo rises). **Chosen.** Clips and waveforms stay exact: `px = frame × pxPerFrame`, as today. Only the grid and ruler become per-segment. The default zoom is 60 px/s, which keeps today's 120 px bar at 120 BPM 4/4.

**3. Position unit**

- **A. Integer ticks** (MIDI-style, e.g. 960 PPQ). Exact and familiar, but coarse for audio. At 20 BPM one tick is about 3 ms, too coarse to line up recorded takes (M4 latency compensation needs sample accuracy). Migrating `startFrame` values would also round them.
- **B. `f64` quarter-note beats.** **Chosen.** Converting frame → beat → frame at a constant tempo comes back to the same frame (relative error ~1e-16 on values below 2³²). Bar lengths `numerator × 4 / denominator` are exact in binary, because the denominator is a power of two. `serde_json` and JavaScript both round-trip `f64` through JSON exactly. M7 can still quantise notes to ticks on top of this.

**4. Engine**

- **A. Send the tempo map to the engine now** (a segment table in layout v3). Nothing on the audio thread would read it yet.
- **B. Resolve beats to frames on the main thread** when the arrangement tables are written. The engine stays frame-only, and the layout stays v2. **Chosen.** The engine gets a tempo segment table (a layout bump) with its first consumer: a tempo-synced delay (M3), the metronome (M4) or MIDI (M7).

**5. Where the math lives**

- **A. Only in TypeScript.** M6 would then have to re-derive it.
- **B. Rust in `oxidaw-project`, mirrored in TypeScript, with both checked against one shared vector fixture.** **Chosen.** The conversion belongs to the project document: validation, migration and the native render all need it, and `oxidaw-project` is the crate that owns the document. (`ARCHITECTURE.md` lists "tempo map" under `oxidaw-engine`; that line gets updated. The engine gets its compiled segment form later, per option 4.) A wasm call per ruler redraw would be overkill for about 60 lines of arithmetic.

## Decision

### 1. Project schema v3

`SCHEMA_VERSION = 3`. Both `oxidaw-project` and `model.ts` migrate v2 → v3 on load.

- **`tempoMap: TempoPoint[]`**, each `{ beat, bpm }`:
  - `beat` is an `f64` position in quarter notes from the start, and `bpm` is quarter-note BPM.
  - Tempo is a **step**: it holds from its `beat` until the next point.
- **`meterMap: MeterChange[]`**, each `{ bar, numerator, denominator }`:
  - `bar` is a 0-based integer. A time signature can only change on a bar line.
  - Anchoring by bar index rather than by beat means that editing an earlier signature can never leave a later change off a bar line.
- **Entries are keyed by position, not by UUID.** This is a deliberate exception to ADR-0007's "every addressable entity gets a stable UUID". Validation makes positions unique, and a sorted map's natural key is its position. In a future CRDT, two users adding a tempo at the same beat *should* resolve to one entry, not two. Moving a marker (M4) is a remove plus an add.
- **Replaced fields:** `tempoBpm` and `timeSignature` are removed, so there's a single source of truth. The hub's create form still asks for a tempo and a signature, which become the first entries.
- **Clips:** `Clip.startFrame` is replaced by **`startBeat`** (`f64`). `offsetFrames` and `lengthFrames` stay in frames at the project rate.
- **Validation:**
  - Both maps are non-empty, with their first entry at 0.
  - Positions are strictly increasing and finite.
  - `bpm` stays within `TEMPO_RANGE_BPM`, and signatures follow the existing numerator/denominator rules.
  - At most 1024 entries per map.
  - `startBeat` is finite and ≥ 0.
- **Migration v2 → v3:**
  - `tempoMap = [{ beat: 0, bpm: tempoBpm }]`
  - `meterMap = [{ bar: 0, ...timeSignature }]`
  - `startBeat = startFrame × tempoBpm / (60 × sampleRate)`, which is exact enough that re-resolving it gives back the same frame.
- The golden fixture becomes `project-v3.json`. `project-v1.json` and `project-v2.json` stay as migration fixtures.

### 2. Conversion (`oxidaw-project::tempo`, `web/src/lib/project/tempo.ts`)

The map is pre-computed once into segments, each with its start in beats and seconds.

- `beatToSeconds` and `secondsToBeat` do a binary search over the segments, then a linear step.
- `barToBeat` and `beatToBarBeat` (for the readout and snapping) walk the meter map.
- Frames = `round(seconds × sampleRate)`, rounded **once**, at the point of use. The same formula runs in the same order in both languages.
- `tempo-vectors.json` is a shared fixture: maps with changes mid-bar and mid-beat, 7/8 and 5/16 signatures, and 20 and 999 BPM. Both test suites must produce identical frames for it.

### 3. Engine and arrangement sync

No engine or layout change. `ArrangementSync` resolves each clip's `startBeat` to a frame before writing the tables. A tempo edit is a project change, so it already triggers a re-sync and swap. The existing `u32` frame bound still applies, and clips past it are reported as dropped, as today.

### 4. The playhead keeps its musical position

Whenever the tempo or meter map changes (an edit, an undo or a redo), the session reads the playhead's beat under the old map and seeks to that beat's frame under the new one. The playhead then stays on the same bar, which is what every DAW does. During playback this is a seek, with the same lack of declick as a ruler seek (ADR-0009).

### 5. Timeline

- **Time-linear axis** at 60 px/s. `pxPerFrame` is constant; clips and waveforms are unchanged apart from `startBeat → frame`.
- **Grid:** one absolutely positioned element per **segment** (a stretch where both tempo and meter are constant). Each element keeps today's repeating bar/beat gradient, with its own bar width and phase. That means O(changes) elements rather than O(bars).
- **Ruler:** one label per bar (as today), at its computed position.
- **Tempo lane:** a thin strip under the ruler shows each tempo point ("120") and each meter change ("3/4") at its position.
- **Snapping** (import, drop, new markers) goes to the nearest grid beat (the signature's denominator note) through the maps.
- **Readout:** `bars.beats.sixteenths` goes through the maps.

### 6. Editing

The editing model stays minimal, with no marker dragging (that's M4). Every edit is undoable and uses the same merge keys as the current tempo and signature fields.

- **Toolbar tempo and signature fields** show and edit the entry **in effect at the playhead**, not always the first one. With a single-entry map they behave exactly as they do today.
- **"+ Tempo" / "+ Meter" buttons** on the tempo lane add a change at the playhead, copying the current value:
  - A tempo change is snapped to the grid beat.
  - A meter change goes on the next bar line, or the current one if the playhead is exactly on it.
  - If an entry already exists at that position, it is selected instead.
- **Clicking a marker** selects it and moves the playhead to it. The toolbar fields then edit that marker.
- **Delete** removes the selected marker. The first entry of each map can't be deleted.
- **Selection** becomes a union: a clip, a tempo point, or a meter change.

### 7. Explicitly not in scope

- **Tempo ramps** (gradual accelerando/ritardando). A step-only map covers most uses. A later `curve` field would be a v4 migration that defaults to `step`.
- **Time-stretching audio to follow tempo.** Clips move but don't change speed.
- **A metronome/click.** It needs the engine-side tempo table, and belongs with recording (M4).
- **Tempo-synced effects** (M3) and MIDI (M7). Both get the engine table when they arrive.

## Consequences

**Positive**
- Clips stay on their bars through tempo and signature changes, which is the behaviour loop-based users expect. MIDI (M7) uses the same position model.
- No layout bump and no engine change, so the real-time code and its byte-diffed artifact are untouched.
- One shared vector fixture makes the TypeScript/Rust duplication testable, and M6 inherits a checked implementation.
- The timeline stays sample-exact for audio, and the grid costs O(tempo changes) elements.

**Negative / costs**
- **Schema v3 is not readable by older builds** (they reject newer versions, ADR-0008), which matters only if an old tab is still open during an upgrade.
- **Tempo edits move audio clips but don't stretch them.** A clip spanning a tempo change covers a different number of beats afterwards, and back-to-back loops can overlap or leave gaps after a tempo change. That's inherent until time-stretching exists.
- **A tempo edit during playback jumps the playhead to keep its bar** (a seek without declick).
- **The conversion math exists twice** (Rust and TypeScript), held together by the vector fixture rather than by one implementation.
- **Bar widths vary with tempo,** so at very fast tempos the bars get narrow until zoom exists (M4).

## Links
[ADR-0004](0004-timeline-waveform-meter-rendering.md), [ADR-0007](0007-project-model-undo-crdt-readiness.md), [ADR-0008](0008-project-sessions-local-persistence.md), [ADR-0009](0009-audio-tracks.md), `docs/MILESTONES.md` (M2).

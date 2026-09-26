# ADR-0013: Clip editing — non-destructive edits, latest clip on top, one undo step per gesture, schema v6

## Status
Accepted (2026-09-26). Pulls M4's clip-editing bullets (`docs/MILESTONES.md`) ahead of R2 and M3 phases 3b–3d at the user's request: recorded takes need to be moved, trimmed and split like in any DAW.

## Context

Today a clip can only be selected (single click) and deleted (Delete/Backspace). Dragging, edge handles, right-click and double-click do nothing, so a guitar take that lands in the wrong place, or has a bad bar in the middle, can't be fixed.

What we already have, and what it means for editing:

- **A clip is a window onto an asset** (ADR-0009, ADR-0010): `{ id, assetId, startBeat, offsetFrames, lengthFrames }`. The start is in beats, so a clip keeps its bar through tempo edits. The offset and length are in frames, because audio isn't time-stretched. Trimming and splitting can be done by changing these three numbers. The audio file is never touched.
- **Every change goes through `History.push`** with a reversible `Edit` (ADR-0008). Consecutive edits with the same `mergeKey` merge into one step, but only within one second, which a slow drag can exceed.
- **The engine plays a flat clip table** of `{ buffer_id, track_slot, start_frame, length_frames, source_offset_frames }` that `ArrangementSync` rebuilds from the project every frame and publishes when it changes (ADR-0009 §3). Overlapping clips on one track sum.
- **`TempoMap`** converts beats and frames both ways and already snaps a beat to the signature's grid (`snapBeat`), which the tempo and meter editors use.
- **Selection** holds one item: a clip, a tempo point or a meter change.

## Options Considered

**Overlapping clips on a track** (dropping a clip over another, or splitting and moving):

1. **Sum them, as now.** Nothing to build, but a moved take plays on top of the one below it. No mainstream DAW does this by default, and it's never what you want when fixing a take.
2. **Destructive overwrite:** trim or split the clip underneath when one is dropped over it (Ableton's arrangement view). Simple for the engine, but moving the top clip away again leaves a hole, and one drop can silently change several other clips.
3. **Latest on top wins, non-destructively** (Logic, Cubase, Studio One): clips keep their full extent in the project, and only the uncovered parts of lower clips play. Moving the top clip away brings the lower one back.

**Chosen: 3.** It's what users of other DAWs expect, and it's reversible. It costs no engine change: `ArrangementSync` already builds the clip table, so it can emit only the visible spans of each clip (a covered clip becomes zero, one or two entries).

**Undo for a drag:**

1. Push an edit on every pointer move and rely on `mergeKey` merging. The one-second window breaks slow drags into several undo steps, and the engine re-publishes on every move.
2. **Preview during the drag and push one edit on release.** The clip is drawn at its preview position; the project, the engine and the history change once.

**Chosen: 2.** Escape cancels a drag by dropping the preview.

## Decision

### 1. Edits (`edits.ts`)

All pure, reversible, and addressed by id (ADR-0007). Each is one undo step.

| Edit | What it changes |
|---|---|
| `moveClips(ids, deltaBeats, trackDelta)` | `startBeat` of each; with `trackDelta ≠ 0`, moves each clip to the audio track that many rows away. Clamped so no clip starts before beat 0 or leaves the audio tracks. |
| `trimClipStart(id, beat)` / `trimClipEnd(id, beat)` | Start: `startBeat`, `offsetFrames` and `lengthFrames` together, so the audio stays where it was on the timeline. End: `lengthFrames`. Clamped to the asset's frames and a minimum length (64 frames). |
| `splitClips(ids, beat)` | Each selected clip under `beat` becomes two: the left keeps the id, the right gets a new one. The split frame is `beatToFrame(beat) − beatToFrame(startBeat)`, exact under tempo changes, because the clip's length is in frames. |
| `duplicateClips(ids)` | Copies placed right after the selection's end, same tracks. |
| `removeClips(ids)` | Replaces `removeClip`; restores each clip at its index on undo. |
| `renameClip(id, name)`, `setClipMuted(id, muted)` | The new fields in §3. |

**Stacking order is the order of `track.clips`.** A clip that's moved, trimmed, duplicated or recorded goes to the end of its track's array, so it's on top. Undo restores the old order.

### 2. Playback: visible spans (`arrangement-sync.ts`)

For each track, clips are laid down in array order and each one hides what's under it. The table gets one entry per visible span. A muted clip is skipped and hides nothing. The engine, the layout (v4) and the wasm don't change. Extra entries count against the 1024-clip table like any others, and an overflow is reported in `SyncStatus.clipsDropped`, as today.

Cuts at a covered clip's boundary are hard, so they can click. Crossfades in phase E2 fix that.

This supersedes ADR-0012 §4's "overlapping clips sum": a new take now hides what it's recorded over.

### 3. Project schema v6

- `Clip.name?: string`. When it's absent, the clip shows its asset's name, as today; split halves share it.
- `Clip.muted: boolean`, default `false`.
- The Rust `oxidaw-project` `Clip` gains both, with serde defaults. The migration v5 → v6 adds `muted: false`. Validation rejects a non-string name and a non-boolean `muted`.
- There's a new fixture, `tests/fixtures/project-v6.json`. The render crate's schema assertion becomes 6.

### 4. Interaction (`Clip.svelte`, `Timeline.svelte`)

- **Pointer events** with pointer capture, so a drag keeps working outside the clip. A press only becomes a drag after 4 px, so a click still just selects.
- **Zones:** the outer 6 px at each end of a clip trim (fewer on a narrow clip, which keeps a middle to grab), and the rest moves. The cursor shows which: `ew-resize` or `grab`.
- **Moving** follows the pointer horizontally, and vertically across audio tracks. Moving several selected clips moves them all by the same amount.
- **Snap:** on by default, toggled in the toolbar (shortcut `G`). Snap applies to the dragged clip's start, or to the edge being trimmed, using `TempoMap.snapBeat`. Hold **Alt** while dragging to bypass it.
- **Escape** cancels the drag in progress.
- Clip editing is disabled while recording.

### 5. Selection, keyboard, context menu

- **Selection** holds a set of clip ids (or one tempo point or meter change, as now). Click selects one. Shift- or Ctrl/Cmd-click adds or removes. Clicking an empty lane clears it.
- **Keys:**

  | Key | Action |
  |---|---|
  | `S` | Split the selected clips at the playhead |
  | `Ctrl/Cmd+D` | Duplicate the selection (the browser's bookmark shortcut is prevented) |
  | `Delete` / `Backspace` | Delete the selection |
  | `M` | Mute/unmute the selected clips |
  | `G` | Toggle snap |

- **Right-click on a clip** selects it (unless it's already selected) and opens a menu:
  - Split here
  - Split at playhead
  - Duplicate
  - Mute/Unmute
  - Rename…
  - Delete

  It's our own component (`role="menu"`, arrow keys, Enter, Escape). The Menu key and Shift+F10 also open it. Rename edits the clip label in place.
- **Double-click** does nothing in E1. It's kept free for a clip editor later.
- Right-click on an empty lane keeps the browser's menu until there's something to offer (Paste, in E2).

### 6. Delivery in two phases, one PR each

| Phase | Contents |
|---|---|
| **E1 — basic editing** | §1–§5: move (also across tracks), trim, split, duplicate, delete, multi-select, snap, context menu, clip mute and rename, latest-on-top playback, schema v6. |
| **E2 — finishing touches** | Fade-in/out handles, automatic crossfades where clips overlap, clip gain, copy/paste, marquee selection, a loop region. Fades and gain have to be applied in the engine (sample-accurate, allocation-free, and matching M6's offline render), so E2 needs a layout v5 `ClipEntry` and schema v7. It will get its own amendment to this ADR before any code. Detailed instead in [ADR-0016](0016-fades-crossfades-clip-gain.md) (layout v7, schema v8); the loop region went to ADR-0015. |

Each phase ends green and is reported before the next one starts. Tests:

- **Unit:**
  - every edit and its undo, including splits and trims under a tempo change;
  - the visible-span resolver: nested, partial, fully covered and muted clips;
  - the snap and clamp rules;
  - the v5 → v6 migration, in both TypeScript and Rust.
- **Playwright:**
  - drag a clip and check that its start moved and snapped;
  - trim an edge;
  - split with `S`;
  - duplicate from the context menu;
  - check that one Undo restores each.

### 7. Explicitly not in scope

- Time-stretching and pitch-shifting clips.
- Slip editing (moving the audio inside a fixed clip window).
- Ripple editing, nudging with the arrow keys, and comping/take lanes.
- A zoom-dependent finer grid (snap uses the time signature's beat for now).
- Editing MIDI clips (M7).

## Amendments during E1 (2026-09-26)

- **Window listeners, not pointer capture.** A clip moved to another track is a new element in another lane (its `{#each}` block is keyed per lane), and pointer capture ends when its element is removed. The drag listens for `pointermove`/`pointerup`/`pointercancel` on the window from the press to the release instead, which also keeps working outside the clip.
- **`muted` is required in v6, not a serde default.** The v5 → v6 migration adds it (in Rust and TypeScript), so a v6 document without it is invalid, like every other field. `name` is optional and is dropped when a rename sets it back to the asset's name.
- **A split selects both halves,** so S twice at different playhead positions keeps cutting the same material.
- **"Split here" is disabled** when the pointer isn't inside a clip by more than the minimum length (64 frames), and when the menu was opened from the keyboard, since there's no pointer position then. "Split at playhead" is always there.
- **The keyboard-opened menu** appears under the clip: the Menu key and Shift+F10 fire `contextmenu` at (0, 0) in Chromium.
- **Duplicate selects the copies,** so Ctrl+D repeated lays out copies end to end.

## Consequences

- **Good:**
  - Edits are non-destructive and cheap: no audio is rewritten, and undo is exact.
  - Overlaps behave as in other DAWs.
  - E1 needs no engine, layout or wasm change, so there's no wasm rebuild and no real-time risk.
- **Hard cuts** between overlapping clips can click until E2's crossfades.
- **Schema v6 bump,** a strict extension with a migration.
- **More clip-table entries:** a heavily layered track uses more of the 1024 entries.
- **Order of work:** E1, then (with the user's go-ahead) E2 or R2, then M3 3b–3d. PR #7 (3a) and PR #8 (R1) should be merged first, since this branch sits on top of them.

## Links

- ADR-0007/0008 (edits and history), ADR-0009 §3 (arrangement sync), ADR-0010 (beats, frames, snapping), ADR-0012 §4 (overlaps, superseded here).
- MDN: Pointer Events (`setPointerCapture`), `contextmenu` event, WAI-ARIA menu pattern.

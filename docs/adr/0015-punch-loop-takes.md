# ADR-0015: Punch, loop recording and takes — one beat-anchored loop region, engine-side looping, continuous take files, comping on take lanes

## Status
Accepted (2026-09-26). Details phase R3 of [ADR-0012](0012-audio-recording.md), which listed punch-in/out, loop recording, take lanes and comping as out of scope for R1. The user asked for all three. Builds on ADR-0010 (beats and frames), ADR-0012 (capture ring, takes), ADR-0013 (latest clip on top, visible spans) and ADR-0014 (count-in). It also takes over the loop region listed under E2 in ADR-0013 §6.

## Context

- **The engine can't loop.** The playhead only moves forward, or jumps on `CMD_TRANSPORT_SEEK`. A loop sent as a seek from the page lands a render quantum or more late, and stops working in a background tab, where `requestAnimationFrame` stops.
- **Capture records carry their timeline frame** (ADR-0012 §2). A block split by a command already gives two records, so each record's frame is exact. The recorder Worker fills a forward gap in the frames with silence and marks a dropout. A backward jump, which a loop would cause, currently breaks it.
- **A clip is a window onto an asset** (`startBeat`, `offsetFrames`, `lengthFrames`), and the latest clip on a track hides the ones under it (ADR-0013 §2). Covered clips keep their full extent and come back when the top one moves.
- **Takes are added as one undo step,** after they have been decoded (ADR-0012, amendments during R1).
- **The project is at schema v6** and the shared memory at layout v5.

## Options Considered

**1. The region**

1. **Separate loop and punch regions** (Cubase, Logic). You can loop eight bars and punch into one of them. That means two sets of handles in the ruler and more for a new user to learn.
2. **One region, two switches** (Pro Tools). Loop repeats the region. Punch records only inside it. Loop and Punch together means loop recording.

**Chosen: 2.** It covers punch-in, loop playback and loop recording with one gesture. A separate punch region can be added later without changing anything decided here.

**2. Where the loop happens**

1. **The page seeks back** when the playhead passes the end. It is late by a render quantum or more, it stops in a background tab, and capture records around the jump are ambiguous.
2. **The engine wraps the playhead** at the exact frame, splitting the block as a command does. **Chosen.** It's sample-accurate, it keeps working in a background tab, and the capture ring's per-record frames stay exact.

**How the engine learns the region:**

1. **Two new commands** with frames in `target_id`. After a tempo edit, the region in frames changes too, and for a block or two the engine could have the new tempo with the old loop.
2. **Two words in the arrangement table's header**, published with the clip, tempo and click tables in the same swap. **Chosen.** The region then always matches the tempo it was converted with. The header has 60 unused bytes, so no region moves.

**3. What a loop recording is stored as**

1. **One file per pass.** Many small files, and the Worker has to open files on the audio's schedule.
2. **One continuous file per armed track,** with each pass a clip window onto it. **Chosen.** It's the file R1 already writes, just longer. Each pass is a clip with a different `offsetFrames`. The audio before and after each pass stays in the file, so trimming a take can bring it back.

**Punch-in follows the same idea:** the whole take is written from Play, and the clip is the window `[in, out]`. No audio is lost at the punch points, and nothing new is needed in the engine or the Worker.

**4. Takes and comping**

1. **Take folders** (Logic). A new container in the track holds the takes and a comp list, and playback reads the comp. This needs a second kind of timeline object, and the E1 editing tools don't apply to it.
2. **Lanes of ordinary clips** (Cubase, Studio One). Each clip gets a lane number, which only affects how it's shown when the track is expanded. What plays is still decided by ADR-0013's rule: the latest clip on top wins. Comping a range from a lane splits that lane's clip at the range's edges and moves the middle piece to the top. **Chosen.** Takes are just clips, so move, trim, split, mute, rename, undo and playback all work unchanged, with no engine work.

## Decision

### 1. The loop region (schema v7)

- `Project.loop: { startBeat, endBeat } | null`, plus `Project.loopEnabled: boolean` and `Project.punchEnabled: boolean`. It's saved in the project, like Logic's cycle area, because it belongs to the song being worked on.
- The region is in **beats**, so it keeps its bars through tempo edits (ADR-0010). It must be at least one beat long.
- **Ruler:**
  - Drag in a strip above the ruler to draw the region.
  - Drag an edge to resize it, or the middle to move it. Snap applies, and Alt bypasses it (ADR-0013 §4).
  - Click the region to turn Loop on or off.
  - The region shows orange when Loop is on, red when Punch is on, and grey when both are off.
- **Toolbar:** Loop (`L`) and Punch (`P`) toggles next to Click and Count-in.
- **Context menu:** "Loop selection" on a clip sets the region to the selected clips' extent, snapped outwards to the grid.
- The migration from v6 to v7 adds `loop: null`, `loopEnabled: false`, `punchEnabled: false` and `Clip.lane: 0` (§4), in both TypeScript and Rust. There's a new fixture, `project-v7.json`.

### 2. Engine looping (layout v6)

- **Arrangement header:** `+0x04 loop_start_frame u32` and `+0x08 loop_end_frame u32`. `loop_end_frame > loop_start_frame + 128` means loop on; otherwise it's off (zeroed, as today). The words are published with the rest of the tables by the same `CMD_ARRANGEMENT_SWAP`. `ArrangementSync` writes them when Loop is on, converting through the tempo map.
- **Wrap:** while playing, if the playhead reaches `loop_end_frame` from before it, the engine splits the block at that frame and continues from `loop_start_frame`. Clips, the click and capture all see a seek at that sample. If playback starts past the end, the engine doesn't wrap, so the song plays on.
- **Capture records:** the first reserved header word becomes `pass u32`, the number of wraps since `CMD_TRANSPORT_PLAY`. A record never spans a wrap. The Worker can then tell a wrap (the pass goes up) from a dropped record (a gap within a pass).
- The layout size doesn't change, but the version goes to 6 (these words were "reserved, zero"). The wasm is rebuilt, and ARCHITECTURE §10.7 and §10.9 are updated with the code.

### 3. Recording modes

| Loop | Punch | Record does |
|---|---|---|
| off | off | As R1: play from the playhead. One take, placed where it was recorded. |
| off | on | Play from one bar before punch-in, or from the playhead if that's earlier. The whole take is written, and the clip is the window `[in, out]`. The transport stops by itself one bar after punch-out. If Stop is pressed before punch-in, there's no take. |
| on | either | **Loop recording.** Play from the playhead, or from the loop start if the playhead is at or past the loop end. Each pass through the region becomes a take. Stop ends it. |

- The count-in (ADR-0014) still comes before playback starts, in every mode.
- **Loop passes:**
  - A pass that started inside the region (the first one, if the playhead was there) is a take from where it started.
  - An unfinished last pass is kept if it's at least one bar long. Anything shorter is usually just the time it took to reach Stop.
  - The audio recorded before the region (pre-roll) is in the file but gets no clip.
- **What you hear while recording:** on armed tracks, `ArrangementSync` removes existing clips from the punch or loop region for as long as the recording lasts, so an old take doesn't play under the new one. Outside the region, and on other tracks, everything plays as usual. Input monitoring stays the track's own setting. Switching it automatically at the punch points is not part of R3.
- **Compensation:** the latency (ADR-0014) moves the whole file earlier first, and then the windows are cut from it. So a punch clip starts exactly at punch-in on the timeline.
- **Recorder Worker:** it writes one continuous file per armed track and returns a list of passes, `{ pass, timelineFrame, fileFrame, frames }`, instead of a single start frame. A dropout is still marked per take.
- **Names and undo:** the asset is "`<track>` take `<n>`.wav", as in R1, and each pass's clip is named "take `<n>`.`<pass>`". The whole recording is one undo step.

### 4. Take lanes and comping

- `Clip.lane: number` (≥ 0) is the row the clip is drawn in when its track is expanded. It **doesn't affect playback**: the latest clip on top still plays.
- **New takes** go to the lowest lane that has no clip overlapping them. Loop passes therefore stack on lanes 1, 2, 3… above whatever was there. The last pass is on top, so it's what plays, as in other DAWs.
- **Expanding a track:** a chevron in the track header (and double-clicking an empty part of the lane) shows one row per lane under the track. The track's own row then shows the comp: the parts of each clip that play. On the lanes, the parts that play are drawn in full colour and the covered parts are dimmed. Whether a track is expanded is a view setting, kept per browser like the zoom.
- **Comping:**
  - Drag across a lane to choose a range (snapped, with Alt to bypass). Each clip on that lane in the range is split at the range's edges, and the middle piece moves to the top. It's one undo step. It's a combination of E1's split and reorder, so it needs no new playback code.
  - Clicking a take on a lane without dragging brings the whole take to the top.
- **Lanes and E1 editing:**
  - E1 editing works on lanes as it does on the track.
  - Dragging a clip vertically inside an expanded track changes its lane. Dragging it past the last lane moves it to the next track, as in E1.
  - Moving or trimming a clip still puts it on top (ADR-0013 §1).
  - Context menu: "Move to new lane", and "Remove unused takes", which deletes clips that are entirely covered. It's one undo step and asks first when the result can't be heard.
- **Comp edges are hard cuts,** so they can click, as ADR-0013 already notes for covered clips. E2's automatic crossfades fix that. See Consequences.

### 5. Delivery in two phases, one PR each

| Phase | Contents |
|---|---|
| **R3a — loop and punch** | §1, §2, §3 apart from loop recording: the loop region in the ruler and the project, Loop and Punch toggles, engine wrap and layout v6, loop playback, punch recording with pre-roll and auto-stop, silencing armed tracks inside the region, schema v7 with `lane` defaulting to 0. |
| **R3b — loop recording and comping** | §3's loop recording (passes in the Worker, one clip per pass), §4's lanes, expanded tracks, comping by range and by click, the new context-menu items. |

Each phase ends green and is reported before the next one starts.

### 6. Tests

- **Engine:**
  - the wrap lands on the exact frame, including mid-block and across a render-quantum boundary;
  - clips, the click and capture follow the wrap;
  - there's no wrap when playback starts past the end, or when the region is too short;
  - capture records carry the pass number, and none spans a wrap.
- **TypeScript unit:**
  - loop words published with the tempo, and republished after a tempo edit;
  - the migration from v6 to v7, in TypeScript and Rust;
  - the Worker's pass splitting, with a dropout within a pass and a dropout across a wrap;
  - punch windows after compensation;
  - loop-pass rules (partial first pass, short last pass);
  - lane assignment;
  - comping and its undo, as edits;
  - clips inside the region on armed tracks are left out while recording.
- **Playwright:**
  - draw and move the loop region, and check that playback wraps;
  - a punch recording gives a clip exactly `[in, out]` and stops one bar after;
  - three passes of loop recording give three clips on three lanes, with the last one playing;
  - comping a range changes which clip plays there, and one Undo restores it.

### 7. Explicitly not in scope

- A punch region separate from the loop region.
- Automatic input monitoring at the punch points.
- Comping several tracks together (grouped takes, for multitrack drums).
- Crossfades at comp edges (E2).
- Recording MIDI in a loop (M7).

## Consequences

- **Good:**
  - Takes are just clips, so everything E1 does works on them, and the engine plays comps with no new code.
  - Punch and loop recording never lose audio: the windows can be widened later.
  - Looping is sample-accurate and keeps going in a background tab.
- **Engine and layout change (v6):** a wrap check per block and a pass counter. No size change and no new command.
- **Schema v7:** `Project.loop`, `loopEnabled`, `punchEnabled` and `Clip.lane`. It's a strict extension with a migration.
- **One region for loop and punch** means you can't loop a wide section while punching a narrow one. That's a later addition if it's missed.
- **Comp edges and loop wraps are hard cuts.** Comping without crossfades will click at some edits. **Recommendation:** do E2's automatic crossfades straight after R3, before M3 3b.
- **Files hold more than plays:** pre-roll and punch handles stay on disk. "Remove unused takes" deletes clips, not files. Cleaning up unused assets is a separate, later job.
- **ADR-0013 §6 changes:** E2's loop region moves here, and E2's engine change becomes layout v7, since v5 and v6 are taken.

## Amendments during R3a

Decisions made while building R3a that this ADR left open or got slightly different:

1. **Validation vs the UI.** A saved region only has to satisfy `0 ≤ startBeat < endBeat` (finite). The strip never makes one shorter than a beat; the engine ignores anything within 128 frames (`MIN_LOOP_FRAMES`).
2. **Loop recording is blocked until R3b.** Record is disabled while Loop is on ("Turn Loop off to record"), and Loop, Punch and the region are locked while recording. So in R3a the Worker never sees a wrap: the engine writes the `pass` word, and nothing reads it yet.
3. **One edit for the loop state.** `setLoop(project, { loop?, loopEnabled?, punchEnabled? })` replaces three separate edits, so "Loop selection" (region plus Loop on) is one undo step.
4. **Loop and Punch need a region.** Both toggles (and `L`/`P`) are disabled without one. Clearing the region leaves the flags as they were; Record only punches when `punchEnabled` and a region exist.
5. **Pre-roll and count-in.** The pre-roll is one bar at punch-in's meter and tempo. With Count-in on, the count-in plays first, from the pre-roll's start.
6. **Auto-stop is watched from the main thread,** on every animation frame, so it lands up to a frame after "one bar past out". That's harmless: the clip is cut at out. A telemetry read from before the pre-roll seek is ignored.
7. **Stopped between in and out:** the clip runs from in to where the take ended. Stopped before in: no clip, and the file is cleaned up with other unused assets on the next open.
8. **Where it's drawn.** The strip is its own 14 px row above the ruler, and the region is also shaded faintly across the lanes. Right-clicking the region gives Loop, Punch and "Clear loop region".

## Amendments during R3b

1. **A lone short pass is kept.** "An unfinished last pass shorter than a bar is dropped" only applies when there's an earlier pass to keep. A loop recording stopped before its first wrap keeps its one pass, however short, like a plain take.
2. **Pass numbering.** Clips are numbered by the passes that got a clip: "take 3.1" is the first pass kept, so a pre-roll-only first pass doesn't leave a gap in the names.
3. **New takes use the lowest free lane in every mode,** not just loop recording: a plain or punch take over an existing clip lands on lane 1.
4. **Comp versus move on a lane.** On a take lane, dragging a clip's body chooses a comp range and dragging its name strip moves the clip (like Logic's Quick Swipe). The edges still trim. Dragging on empty lane space also comps.
5. **"Bring to top" takes the whole pass.** Clicking a take on a lane brings every piece of it on that lane (same asset, same lane) to the top, so a pass that was comped before comes back whole.
6. **Moving between lanes.** Dragging a clip over a take lane moves it to that lane (and track); over a track's own row it keeps its lane. The lane is clamped at 0. "Past the last lane moves to the next track" falls out of this: below the last lane is the next track's row.
7. **"Remove unused takes" doesn't ask.** It's one undo step, so it deletes straight away, like Delete. It works on the tracks of the selected clips and leaves muted clips alone, since muting was a choice.
8. **Lanes shown.** An expanded track shows lanes 0 to its highest lane in use; "Move to new lane" (the context menu) makes the next one. Expanded tracks are remembered in `localStorage` (`oxidaw.expandedTracks`).

## Links

- ADR-0010 (beats and frames), ADR-0012 §2 and §4 (capture records, takes), ADR-0013 §1, §2 and §6 (latest on top, visible spans, E2), ADR-0014 §2 (count-in).
- Pro Tools (one region for loop and punch), Cubase and Studio One (lanes and comping by range), Logic (take folders), for comparison.

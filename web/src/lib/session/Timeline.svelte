<script lang="ts">
  // Arrangement view: bar ruler, tempo lane, one row per track (header +
  // lane), and the playhead. The x-axis is time (ADR-0010 §5): bars narrow
  // as the tempo rises. Audio lanes hold clips (dropping files on one
  // imports them); MIDI clips come in M7. Clicking the ruler moves the
  // playhead. The grid is one element per stretch of constant tempo and
  // meter, each a repeating CSS gradient — not one element per line.
  // The loop strip above the ruler sets the loop region (ADR-0015 §1),
  // which is also shaded across the lanes.
  //
  // Clip editing (ADR-0013): a clip drag is previewed by drawing the clips
  // from a copy of the project with the drag's edit applied; the real
  // project, the engine and the history change once, on release.
  //
  // Take lanes (ADR-0015 §4): an expanded audio track shows a row per lane
  // under it. Dragging across a lane comps that range (previewed the same
  // way), clicking a take there brings it to the top, and dragging a clip
  // by its name onto another lane moves it there.
  import ContextMenu, { type MenuItem } from '../ui/ContextMenu.svelte';
  import Icon from '../ui/Icon.svelte';
  import { recording } from '../audio/recording.svelte';
  import type { Edit } from '../project/history.svelte';
  import { engineStore } from '../audio/engine-store.svelte';
  import { sessionAudio } from '../audio/session-audio.svelte';
  import { visibleSpans, type Span } from '../audio/visible-spans';
  import {
    MAX_MAP_ENTRIES,
    TRACK_KINDS,
    isAudioClip,
    type Project,
    type Track,
    type TrackKind,
  } from '../project/model';
  import { TempoMap } from '../project/tempo';
  import { compRange, splitClips } from '../project/edits';
  import AddTrackMenu from './AddTrackMenu.svelte';
  import Clip from './Clip.svelte';
  import NoteClip from './NoteClip.svelte';
  import { pianoRoll } from './piano-roll.svelte';
  import LoopStrip from './LoopStrip.svelte';
  import TrackHeader from './TrackHeader.svelte';
  import {
    addMeterAt,
    addTempoAt,
    addTrackOfKind,
    applyClipEdit,
    bringTakeToTop,
    clipTiming,
    compLane,
    copySelection,
    createNoteClip,
    cutSelection,
    deleteSelection,
    duplicateSelection,
    isAudible,
    loopSelection,
    moveSelectionToNewLane,
    pasteClipboard,
    removeFadesOfSelection,
    removeUnusedTakesOfSelection,
    renameClipTo,
    resetGainOfSelection,
    splitSelection,
    toggleMuteSelection,
  } from './actions';
  import { dragEdit, type ClipDrag, type ClipZone } from './clip-drag';
  import { expandedTracks } from './expanded.svelte';
  import { clipboard } from './clipboard.svelte';
  import { boxBetween, marqueeSelection, touching, type Box } from './marquee';
  import { selection, type Selected } from './selection.svelte';
  import { snap } from './snap.svelte';
  import { TRACK_KIND_ICONS } from './track-kind-icons';

  let { project, playheadSec }: { project: Project; playheadSec: number } = $props();

  /** Zoom: 120 px per bar at 120 BPM 4/4, as the bar-linear timeline had. */
  const PX_PER_SECOND = 60;
  const MIN_BARS = 32;
  /** Bar numbers closer than this to the previous shown one are skipped. */
  const MIN_LABEL_GAP_PX = 28;

  /** Pointer travel before a press becomes a drag, so a click still just selects. */
  const DRAG_THRESHOLD_PX = 4;

  interface ActiveDrag extends ClipDrag {
    x: number;
    y: number;
    started: boolean;
    cancelled: boolean;
    /** Plain click on a clip that was already selected: select just it, unless it turns into a drag. */
    selectOnClick: boolean;
    row: number;
    /** The anchor's take lane when the drag started, and how far it's moved. */
    fromLane: number;
    laneDelta: number;
    edit: Edit | null;
  }

  /** A comp range being dragged across a take lane. */
  interface CompDrag {
    trackId: string;
    lane: number;
    laneEl: HTMLElement;
    x: number;
    /** The beat under the press, unsnapped. */
    beat: number;
    /** The take pressed, which a click without a drag brings to the top. */
    clipId: string | null;
    started: boolean;
    cancelled: boolean;
    range: { startBeat: number; endBeat: number } | null;
    edit: Edit | null;
  }

  // `.raw`: replaced whole on every move, and it holds an Edit (functions).
  let drag = $state.raw<ActiveDrag | null>(null);
  let comp = $state.raw<CompDrag | null>(null);
  /** Set from a drag's release until its click has passed, so the lane doesn't clear the selection. */
  let suppressClick = false;
  let menu = $state<{ x: number; y: number; items: MenuItem[]; label?: string } | null>(null);

  /** A marquee being dragged on a track's own row (ADR-0016 §6). */
  interface MarqueeDrag {
    x: number;
    y: number;
    /** Shift, Ctrl or Cmd at the press: add to the selection. */
    additive: boolean;
    /** The selection before the press, which Escape restores. */
    before: Selected | null;
    started: boolean;
    cancelled: boolean;
    rect: Box | null;
  }
  let marquee = $state.raw<MarqueeDrag | null>(null);
  let renamingId = $state<string | null>(null);
  let timelineEl = $state<HTMLDivElement>();

  const tempo = $derived(TempoMap.of(project));
  const audioTrackIds = $derived(project.tracks.filter((t) => t.kind === 'audio').map((t) => t.id));
  const instrumentTrackIds = $derived(
    project.tracks.filter((t) => t.kind === 'instrument').map((t) => t.id),
  );
  /** The track ids a clip of this kind can sit on: its rows for dragging between tracks. */
  function rowsFor(clipId: string): readonly string[] {
    const clip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
    return clip && !isAudioClip(clip) ? instrumentTrackIds : audioTrackIds;
  }
  // What the lanes draw: the project, or during a drag, a copy with the drag's edit applied.
  const view = $derived.by(() => {
    const edit = drag?.edit ?? comp?.edit;
    if (!edit) return project;
    const copy = JSON.parse(JSON.stringify(project)) as Project;
    edit.apply(copy);
    return copy;
  });
  // Audio clips only: a note clip has no asset to draw, so it shows on the
  // piano roll (7a.3) rather than as a clip here (ADR-0019 §1). Filtering
  // here rather than at each use narrows the type for the whole template.
  const clipsByTrack = $derived(
    new Map(view.tracks.map((t) => [t.id, t.clips.filter(isAudioClip)])),
  );
  // Note clips, drawn by `NoteClip`: they have no waveform or take lanes, and
  // none of the audio clip gestures apply to them yet.
  const noteClipsByTrack = $derived(
    new Map(view.tracks.map((t) => [t.id, t.clips.filter((c) => !isAudioClip(c))])),
  );
  const pxPerFrame = $derived(PX_PER_SECOND / project.sampleRate);
  const playheadPx = $derived(playheadSec * PX_PER_SECOND);
  const startFrames = $derived(
    new Map(
      view.tracks.flatMap((t) =>
        t.clips.map((c) => [c.id, tempo.beatToFrame(c.startBeat, project.sampleRate)] as const),
      ),
    ),
  );
  /** The parts of each clip on an expanded track that don't play, in px from its left edge. */
  const coveredById = $derived(
    new Map(
      view.tracks
        .filter((t) => expandedTracks.has(t.id))
        .flatMap((track) => {
          const starts = track.clips.map((c) => startFrames.get(c.id) ?? 0);
          const spans = visibleSpans(
            track.clips.map((c, i) => ({
              start: starts[i],
              length: c.lengthFrames,
              muted: c.muted,
            })),
          );
          return track.clips.map(
            (clip, i) => [clip.id, gaps(spans[i], starts[i], clip.lengthFrames)] as const,
          );
        }),
    ),
  );

  /** The parts of `[start, start + length)` outside `spans`, in px from `start`. */
  function gaps(spans: readonly Span[], start: number, length: number) {
    const parts: { left: number; width: number }[] = [];
    let at = start;
    for (const span of [...spans, { start: start + length, end: 0 }]) {
      if (span.start > at) {
        parts.push({ left: (at - start) * pxPerFrame, width: (span.start - at) * pxPerFrame });
      }
      at = span.end;
    }
    return parts;
  }

  /** An expanded track's lanes: one past the highest in use, so there's always lane 0. */
  function lanesOf(clips: readonly { lane: number }[]): number[] {
    const count = Math.max(0, ...clips.map((c) => c.lane)) + 1;
    return Array.from({ length: count }, (_, i) => i);
  }

  const lastClipEndSec = $derived(
    Math.max(
      0,
      ...view.tracks.flatMap((t) =>
        t.clips.map((c) => ((startFrames.get(c.id) ?? 0) + c.lengthFrames) / project.sampleRate),
      ),
    ),
  );
  // Keep a few bars of room past the playhead and the last clip so neither
  // runs off the grid.
  const barCount = $derived(
    Math.max(
      MIN_BARS,
      tempo.barBeat(tempo.secondsToBeat(Math.max(playheadSec, lastClipEndSec))).bar + 9,
    ),
  );
  const endBeat = $derived(tempo.barToBeat(barCount));
  const laneWidthPx = $derived(tempo.beatToSeconds(endBeat) * PX_PER_SECOND);

  const pxAtBeat = (beat: number) => tempo.beatToSeconds(beat) * PX_PER_SECOND;

  const barLabels = $derived.by(() => {
    const labels: { bar: number; px: number }[] = [];
    for (let bar = 0; bar < barCount; bar++) {
      const px = pxAtBeat(tempo.barToBeat(bar));
      const last = labels.at(-1);
      if (!last || px - last.px >= MIN_LABEL_GAP_PX) labels.push({ bar, px });
    }
    return labels;
  });

  // Each segment's gradient is phased to its last bar line, which may lie
  // before the segment (a tempo change mid-bar).
  const gridSegments = $derived(
    tempo
      .gridSegments()
      .filter((seg) => seg.startBeat < endBeat)
      .map((seg) => {
        const left = seg.startSeconds * PX_PER_SECOND;
        const beatPx = seg.secondsPerBeat * PX_PER_SECOND;
        return {
          left,
          width: pxAtBeat(Math.min(seg.endBeat, endBeat)) - left,
          barPx: seg.barBeats * beatPx,
          gridPx: seg.gridBeats * beatPx,
          phasePx: (seg.barLineBeat - seg.startBeat) * beatPx,
        };
      }),
  );

  const assetsById = $derived(new Map(project.assets.map((a) => [a.id, a])));
  let dropTarget = $state<string | null>(null);

  /** The project frame under `clientX` in an element whose left edge is frame 0. */
  function frameAt(element: HTMLElement, clientX: number): number {
    const x = clientX - element.getBoundingClientRect().left;
    return Math.max(0, x / pxPerFrame);
  }

  function seekTo(event: MouseEvent): void {
    engineStore.seek(frameAt(event.currentTarget as HTMLElement, event.clientX));
  }

  function selectTempo(beat: number): void {
    selection.current = { kind: 'tempo', beat };
    engineStore.seek(tempo.beatToFrame(beat, project.sampleRate));
  }

  function selectMeter(bar: number): void {
    selection.current = { kind: 'meter', bar };
    engineStore.seek(tempo.beatToFrame(tempo.barToBeat(bar), project.sampleRate));
  }

  function hasFiles(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes('Files') ?? false;
  }

  function onDragOver(event: DragEvent, track: Track): void {
    if (track.kind !== 'audio' || !hasFiles(event)) return;
    event.preventDefault(); // allows the drop
    dropTarget = track.id;
  }

  function onDrop(event: DragEvent, track: Track): void {
    dropTarget = null;
    if (track.kind !== 'audio' || !event.dataTransfer) return;
    event.preventDefault();
    const frame = frameAt(event.currentTarget as HTMLElement, event.clientX);
    const start = tempo.snapBeat(tempo.frameToBeat(frame, project.sampleRate));
    for (const file of event.dataTransfer.files) {
      void sessionAudio.importFile(file, track.id, start);
    }
  }
  const kinds = Object.keys(TRACK_KINDS) as TrackKind[];

  // ── Clip editing ────────────────────────────────────────────────────

  function onClipPress(event: PointerEvent, clipId: string, trackId: string, zone: ClipZone): void {
    menu = null;
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    const wasSelected = selection.hasClip(clipId);
    // A move or gain drag takes the selection along; the others change one clip.
    const takesSelection = zone === 'move' || zone === 'gain';
    if (additive) selection.toggleClip(clipId);
    else if (!wasSelected || !takesSelection) selection.selectClips([clipId]);
    if (recording.active || !selection.hasClip(clipId)) return;
    const row = rowsFor(clipId).indexOf(trackId);
    const anchor = project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
    drag = {
      zone,
      anchorId: clipId,
      ids: takesSelection ? selection.clipIds : [clipId],
      fromRow: row,
      x: event.clientX,
      y: event.clientY,
      started: false,
      cancelled: false,
      selectOnClick: wasSelected && !additive && takesSelection,
      row,
      fromLane: anchor?.lane ?? 0,
      laneDelta: 0,
      edit: null,
    };
    addEventListener('pointermove', onDragMove);
    addEventListener('pointerup', onDragEnd);
    addEventListener('pointercancel', onDragCancel);
    addEventListener('keydown', onDragKey, true);
  }

  /** The row (among `rows`) whose lane spans `clientY`, or `null` over anything else. */
  function rowAt(clientY: number, rows: readonly string[]): number | null {
    for (const lane of timelineEl?.querySelectorAll<HTMLElement>('[data-track-id]') ?? []) {
      const { top, bottom } = lane.getBoundingClientRect();
      if (clientY >= top && clientY < bottom) {
        const row = rows.indexOf(lane.dataset.trackId!);
        return row >= 0 ? row : null;
      }
    }
    return null;
  }

  /** The take lane that spans `clientY`, or `null` over anything else. */
  function takeLaneAt(clientY: number): { row: number; lane: number } | null {
    for (const lane of timelineEl?.querySelectorAll<HTMLElement>('[data-lane-track]') ?? []) {
      const { top, bottom } = lane.getBoundingClientRect();
      if (clientY >= top && clientY < bottom) {
        return {
          row: audioTrackIds.indexOf(lane.dataset.laneTrack!),
          lane: Number(lane.dataset.lane),
        };
      }
    }
    return null;
  }

  function onDragMove(event: PointerEvent): void {
    if (!drag || drag.cancelled) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.started && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    let { row, laneDelta } = drag;
    if (drag.zone === 'move') {
      // Over a take lane, the clip moves to that lane (of that track);
      // over a track's own row, it keeps its lane.
      const rows = rowsFor(drag.anchorId);
      // Take lanes are an audio clip's; a note clip only changes rows.
      const overLane = rows === audioTrackIds ? takeLaneAt(event.clientY) : null;
      const overRow = rowAt(event.clientY, rows);
      if (overLane) [row, laneDelta] = [overLane.row, overLane.lane - drag.fromLane];
      else if (overRow !== null) [row, laneDelta] = [overRow, 0];
    }
    const snapping = snap.enabled && !event.altKey;
    const edit = dragEdit(
      project,
      drag,
      {
        dx,
        dy,
        fine: event.shiftKey,
        row,
        laneDelta,
        pxPerFrame,
        snapBeat: snapping ? (b) => tempo.snapBeat(b) : null,
      },
      clipTiming(project),
    );
    drag = { ...drag, started: true, row, laneDelta, edit };
  }

  function adjustingGain(clipId: string): boolean {
    return !!drag?.started && drag.zone === 'gain' && drag.ids.includes(clipId);
  }

  function onDragEnd(): void {
    const ended = drag;
    stopDragging();
    if (!ended) return;
    if (ended.started) {
      if (!ended.cancelled) applyClipEdit(ended.edit);
      // The click that follows the release must not reach the lane.
      suppressClick = true;
      setTimeout(() => (suppressClick = false));
    } else if (ended.selectOnClick) {
      selection.selectClips([ended.anchorId]);
    }
  }

  function onDragCancel(): void {
    stopDragging();
  }

  /** Escape cancels the drag; the release that follows then does nothing. */
  function onDragKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !drag) return;
    event.stopPropagation();
    event.preventDefault();
    drag = { ...drag, cancelled: true, started: true, edit: null };
  }

  function stopDragging(): void {
    drag = null;
    removeEventListener('pointermove', onDragMove);
    removeEventListener('pointerup', onDragEnd);
    removeEventListener('pointercancel', onDragCancel);
    removeEventListener('keydown', onDragKey, true);
  }

  $effect(() => stopDragging); // on unmount

  // ── Comping ─────────────────────────────────────────────────────────

  function beatAt(element: HTMLElement, clientX: number): number {
    return tempo.frameToBeat(frameAt(element, clientX), project.sampleRate);
  }

  function onCompPress(event: PointerEvent, trackId: string, lane: number, clipId: string | null) {
    if (event.button !== 0 || recording.active) return;
    menu = null;
    const laneEl = (event.currentTarget as HTMLElement).closest<HTMLElement>('.take-lane')!;
    comp = {
      trackId,
      lane,
      laneEl,
      x: event.clientX,
      beat: beatAt(laneEl, event.clientX),
      clipId,
      started: false,
      cancelled: false,
      range: null,
      edit: null,
    };
    addEventListener('pointermove', onCompMove);
    addEventListener('pointerup', onCompEnd);
    addEventListener('pointercancel', stopComping);
    addEventListener('keydown', onCompKey, true);
  }

  function onCompMove(event: PointerEvent): void {
    if (!comp || comp.cancelled) return;
    if (!comp.started && Math.abs(event.clientX - comp.x) < DRAG_THRESHOLD_PX) return;
    const snapping = snap.enabled && !event.altKey;
    const [a, b] = [comp.beat, beatAt(comp.laneEl, event.clientX)].map((beat) =>
      snapping ? tempo.snapBeat(beat) : beat,
    );
    const range = { startBeat: Math.min(a, b), endBeat: Math.max(a, b) };
    const timing = clipTiming(project);
    const edit = compRange(
      project,
      comp.trackId,
      comp.lane,
      range.startBeat,
      range.endBeat,
      timing,
    );
    comp = { ...comp, started: true, range, edit };
  }

  function onCompEnd(): void {
    const ended = comp;
    stopComping();
    if (!ended) return;
    if (ended.started) {
      if (!ended.cancelled && ended.range) {
        compLane(ended.trackId, ended.lane, ended.range.startBeat, ended.range.endBeat);
      }
      suppressClick = true;
      setTimeout(() => (suppressClick = false));
    } else if (ended.clipId) {
      bringTakeToTop(ended.clipId);
      selection.selectClips([ended.clipId]);
    }
  }

  function onCompKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !comp) return;
    event.stopPropagation();
    event.preventDefault();
    comp = { ...comp, cancelled: true, started: true, range: null, edit: null };
  }

  function stopComping(): void {
    comp = null;
    removeEventListener('pointermove', onCompMove);
    removeEventListener('pointerup', onCompEnd);
    removeEventListener('pointercancel', stopComping);
    removeEventListener('keydown', onCompKey, true);
  }

  $effect(() => stopComping); // on unmount

  function onLaneClick(): void {
    if (!suppressClick) selection.current = null;
  }

  // ── Marquee selection (ADR-0016 §6) ─────────────────────────────────

  function onMarqueePress(event: PointerEvent): void {
    if (event.button !== 0 || (event.target as Element).closest('[data-testid="clip"]')) return;
    event.preventDefault(); // no text selection while dragging
    menu = null;
    marquee = {
      x: event.clientX,
      y: event.clientY,
      additive: event.shiftKey || event.ctrlKey || event.metaKey,
      before: selection.current,
      started: false,
      cancelled: false,
      rect: null,
    };
    addEventListener('pointermove', onMarqueeMove);
    addEventListener('pointerup', onMarqueeEnd);
    addEventListener('pointercancel', stopMarquee);
    addEventListener('keydown', onMarqueeKey, true);
  }

  function onMarqueeMove(event: PointerEvent): void {
    if (!marquee || marquee.cancelled) return;
    const from = { x: marquee.x, y: marquee.y };
    const to = { x: event.clientX, y: event.clientY };
    if (!marquee.started && Math.hypot(to.x - from.x, to.y - from.y) < DRAG_THRESHOLD_PX) return;
    const rect = boxBetween(from, to);
    const clips = [...(timelineEl?.querySelectorAll<HTMLElement>('[data-testid="clip"]') ?? [])];
    const hits = touching(
      clips.map((el) => ({ id: el.dataset.clipId!, box: el.getBoundingClientRect() })),
      rect,
    );
    const before = marquee.before?.kind === 'clips' ? marquee.before.ids : [];
    selection.selectClips(marqueeSelection(before, hits, marquee.additive));
    marquee = { ...marquee, started: true, rect };
  }

  function onMarqueeEnd(): void {
    const ended = marquee;
    stopMarquee();
    if (ended?.started) {
      // The click that follows the release must not clear the selection.
      suppressClick = true;
      setTimeout(() => (suppressClick = false));
    }
  }

  /** Escape puts the selection back; the release that follows then does nothing. */
  function onMarqueeKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !marquee) return;
    event.stopPropagation();
    event.preventDefault();
    selection.current = marquee.before;
    marquee = { ...marquee, cancelled: true, started: true, rect: null };
  }

  function stopMarquee(): void {
    marquee = null;
    removeEventListener('pointermove', onMarqueeMove);
    removeEventListener('pointerup', onMarqueeEnd);
    removeEventListener('pointercancel', stopMarquee);
    removeEventListener('keydown', onMarqueeKey, true);
  }

  $effect(() => stopMarquee); // on unmount

  /** Right-click on empty space in an audio track's row or take lane: "Paste here" (ADR-0016 §5). */
  function onLaneMenu(event: MouseEvent, track: Track): void {
    if (track.kind !== 'audio' || (event.target as Element).closest('[data-testid="clip"]')) return;
    event.preventDefault();
    const lane = event.currentTarget as HTMLElement;
    let beat = tempo.frameToBeat(frameAt(lane, event.clientX), project.sampleRate);
    if (snap.enabled && !event.altKey) beat = tempo.snapBeat(beat);
    menu = {
      x: event.clientX,
      y: event.clientY,
      label: 'Track',
      items: [
        {
          label: 'Paste here',
          disabled: recording.active || clipboard.get(project.id).length === 0,
          run: () => pasteClipboard(beat, track.id),
        },
      ],
    };
  }

  /**
   * Double-clicking empty space on an audio track's row shows or hides its
   * take lanes; on an instrument track's row it adds a note clip there and
   * opens the piano roll on it.
   */
  function onLaneDoubleClick(event: MouseEvent, track: Track): void {
    if (track.kind === 'instrument') {
      if ((event.target as Element).closest('[data-testid="clip"]')) return;
      const lane = event.currentTarget as HTMLElement;
      const beat = tempo.frameToBeat(frameAt(lane, event.clientX), project.sampleRate);
      const id = createNoteClip(track.id, beat);
      if (id) pianoRoll.open(id);
      return;
    }
    if (track.kind !== 'audio' || (event.target as Element).closest('[data-testid="clip"]')) return;
    expandedTracks.toggle(track.id);
  }

  function onClipSelect(clipId: string, additive: boolean): void {
    if (additive) selection.toggleClip(clipId);
    else selection.selectClips([clipId]);
  }

  function onClipMenu(event: MouseEvent, clipId: string): void {
    if (!selection.hasClip(clipId)) selection.selectClips([clipId]);
    const clipEl = event.currentTarget as HTMLElement;
    const rect = clipEl.getBoundingClientRect();
    // The Menu key and Shift+F10 may report no position: open at the clip.
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    const x = fromKeyboard ? rect.left : event.clientX;
    const y = fromKeyboard ? rect.bottom : event.clientY;
    const lane = clipEl.parentElement!;
    const frame = frameAt(lane, x);
    let beat = tempo.frameToBeat(frame, project.sampleRate);
    if (snap.enabled && !event.altKey) beat = tempo.snapBeat(beat);
    // Asks the edit itself, so the item is enabled exactly when there's something to cut.
    const canSplitHere =
      !fromKeyboard && splitClips(project, selection.clipIds, beat, clipTiming(project)) !== null;
    const count = selection.clipIds.length;
    const selected = project.tracks.flatMap((t) => t.clips).filter((c) => selection.hasClip(c.id));
    const muted = selected.every((c) => c.muted);
    const locked = recording.active;
    menu = {
      x,
      y,
      items: [
        {
          label: 'Split here',
          disabled: locked || !canSplitHere,
          run: () => splitSelection(beat),
        },
        {
          label: 'Split at playhead',
          shortcut: 'S',
          disabled: locked,
          run: () => splitSelection(),
        },
        { label: 'Copy', shortcut: 'Ctrl+C', disabled: locked, run: copySelection },
        { label: 'Cut', shortcut: 'Ctrl+X', disabled: locked, run: cutSelection },
        { label: 'Duplicate', shortcut: 'Ctrl+D', disabled: locked, run: duplicateSelection },
        { label: 'Loop selection', disabled: locked, run: loopSelection },
        { label: 'Move to new lane', disabled: locked, run: moveSelectionToNewLane },
        {
          label: 'Remove unused takes',
          disabled: locked,
          danger: true,
          run: removeUnusedTakesOfSelection,
        },
        {
          label: 'Remove fades',
          disabled: locked || selected.every((c) => c.fadeInFrames === 0 && c.fadeOutFrames === 0),
          run: removeFadesOfSelection,
        },
        {
          label: 'Reset gain',
          disabled: locked || selected.every((c) => c.gainDb === 0),
          run: resetGainOfSelection,
        },
        {
          label: muted ? 'Unmute' : 'Mute',
          shortcut: 'M',
          disabled: locked,
          run: toggleMuteSelection,
        },
        {
          label: 'Rename…',
          disabled: locked || count !== 1 || !selected.every(isAudioClip),
          run: () => (renamingId = clipId),
        },
        {
          label: count === 1 ? 'Delete' : `Delete ${count} clips`,
          shortcut: 'Del',
          disabled: locked,
          danger: true,
          run: deleteSelection,
        },
      ],
    };
  }

  function onClipRename(clipId: string, name: string | undefined | null): void {
    if (renamingId !== clipId) return; // the blur after Enter or Escape
    renamingId = null;
    if (name !== null) renameClipTo(clipId, name);
  }
</script>

{#snippet gridLines()}
  {#each gridSegments as seg (seg.left)}
    <div
      class="grid-lines"
      style:left="{seg.left}px"
      style:width="{seg.width}px"
      style:--bar-px="{seg.barPx}px"
      style:--beat-px="{seg.gridPx}px"
      style:--phase-px="{seg.phasePx}px"
    ></div>
  {/each}
{/snippet}

<div
  bind:this={timelineEl}
  class="timeline"
  class:dragging={drag?.started}
  style:--lane-width="{laneWidthPx}px"
  data-testid="timeline"
>
  <div class="grid">
    <div class="loop-corner">Loop</div>
    <LoopStrip {project} {tempo} pxPerSecond={PX_PER_SECOND} />
    <div class="corner">
      <AddTrackMenu onAdd={addTrackOfKind} />
    </div>
    <!-- Mouse-only by design: the keyboard's way to seek is Home (return to start). -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="ruler" onclick={seekTo} title="Click to move the playhead" data-testid="ruler">
      {@render gridLines()}
      {#each barLabels as label (label.bar)}
        <span class="bar-number" style:left="{label.px}px">{label.bar + 1}</span>
      {/each}
    </div>

    <div class="tempo-header">
      <button
        type="button"
        disabled={project.tempoMap.length >= MAX_MAP_ENTRIES}
        onclick={() => addTempoAt(engineStore.telemetry.playheadFrames)}
        title="Add a tempo change at the playhead"
        data-testid="add-tempo"
      >
        + Tempo
      </button>
      <button
        type="button"
        disabled={project.meterMap.length >= MAX_MAP_ENTRIES}
        onclick={() => addMeterAt(engineStore.telemetry.playheadFrames)}
        title="Add a time signature change at the next bar line"
        data-testid="add-meter"
      >
        + Meter
      </button>
    </div>
    <div class="tempo-lane" data-testid="tempo-lane">
      {#each project.tempoMap as point (point.beat)}
        {@const selected =
          selection.current?.kind === 'tempo' && selection.current.beat === point.beat}
        <button
          type="button"
          class="marker tempo"
          class:selected
          style:left="{pxAtBeat(point.beat)}px"
          aria-pressed={selected}
          aria-label={`Tempo ${point.bpm} BPM`}
          onclick={() => selectTempo(point.beat)}
          data-testid="tempo-marker">{point.bpm}</button
        >
      {/each}
      {#each project.meterMap as change (change.bar)}
        {@const selected =
          selection.current?.kind === 'meter' && selection.current.bar === change.bar}
        <button
          type="button"
          class="marker meter"
          class:selected
          style:left="{pxAtBeat(tempo.barToBeat(change.bar))}px"
          aria-pressed={selected}
          aria-label={`Time signature ${change.numerator}/${change.denominator} from bar ${change.bar + 1}`}
          onclick={() => selectMeter(change.bar)}
          data-testid="meter-marker">{change.numerator}/{change.denominator}</button
        >
      {/each}
    </div>

    {#each project.tracks as track (track.id)}
      <div class="header-cell">
        <TrackHeader {track} {project} />
      </div>
      <!-- Clicking empty lane space only clears the selection. -->
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div
        class="lane"
        class:silenced={!isAudible(track, project.tracks)}
        class:drop-target={dropTarget === track.id}
        style:--track-color={track.color}
        onclick={onLaneClick}
        ondblclick={(e) => onLaneDoubleClick(e, track)}
        onpointerdown={onMarqueePress}
        oncontextmenu={(e) => onLaneMenu(e, track)}
        ondragover={(e) => onDragOver(e, track)}
        ondragleave={() => (dropTarget = null)}
        ondrop={(e) => onDrop(e, track)}
        data-testid="track-lane"
        data-track-id={track.id}
      >
        {@render gridLines()}
        {#each clipsByTrack.get(track.id) ?? [] as clip (clip.id)}
          <Clip
            {clip}
            asset={assetsById.get(clip.assetId)}
            startFrame={startFrames.get(clip.id) ?? 0}
            {pxPerFrame}
            selected={selection.hasClip(clip.id)}
            renaming={renamingId === clip.id}
            adjustingGain={adjustingGain(clip.id)}
            onpress={(event, zone) => {
              // Only a take lane's clips comp.
              if (zone !== 'comp') onClipPress(event, clip.id, track.id, zone);
            }}
            onselect={(additive) => onClipSelect(clip.id, additive)}
            onmenu={(event) => onClipMenu(event, clip.id)}
            onrename={(name) => onClipRename(clip.id, name)}
          />
        {/each}
        {#each noteClipsByTrack.get(track.id) ?? [] as clip (clip.id)}
          <NoteClip
            {clip}
            startFrame={startFrames.get(clip.id) ?? 0}
            {pxPerFrame}
            lengthBeats={Math.max(
              1e-6,
              tempo.frameToBeat(
                (startFrames.get(clip.id) ?? 0) + clip.lengthFrames,
                project.sampleRate,
              ) - clip.startBeat,
            )}
            selected={selection.hasClip(clip.id)}
            open={pianoRoll.clipId === clip.id}
            onpress={(event, zone) => onClipPress(event, clip.id, track.id, zone)}
            onselect={(additive) => onClipSelect(clip.id, additive)}
            onmenu={(event) => onClipMenu(event, clip.id)}
            onopen={() => {
              selection.selectClips([clip.id]);
              pianoRoll.open(clip.id);
            }}
          />
        {/each}
        {#if track.kind === 'instrument' && track.clips.length === 0}
          <span class="lane-hint" data-testid="instrument-hint">
            Double-click here, or press Keys, to add notes and play the instrument
          </span>
        {/if}
      </div>
      {#if track.kind === 'audio' && expandedTracks.has(track.id)}
        {@const clips = clipsByTrack.get(track.id) ?? []}
        {#each lanesOf(clips) as lane (lane)}
          <div class="take-header" style:--track-color={track.color} data-testid="take-header">
            Lane {lane + 1}
          </div>
          <!-- Dragging comps; the keyboard edits clips on the track's own row. -->
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
          <div
            class="take-lane"
            class:silenced={!isAudible(track, project.tracks)}
            style:--track-color={track.color}
            onclick={onLaneClick}
            onpointerdown={(e) => {
              if (!(e.target as Element).closest('[data-testid="clip"]')) {
                onCompPress(e, track.id, lane, null);
              }
            }}
            oncontextmenu={(e) => onLaneMenu(e, track)}
            data-testid="take-lane"
            data-lane-track={track.id}
            data-lane={lane}
          >
            {@render gridLines()}
            {#each clips.filter((c) => c.lane === lane) as clip (clip.id)}
              <Clip
                {clip}
                asset={assetsById.get(clip.assetId)}
                startFrame={startFrames.get(clip.id) ?? 0}
                {pxPerFrame}
                selected={selection.hasClip(clip.id)}
                adjustingGain={adjustingGain(clip.id)}
                onLane
                covered={coveredById.get(clip.id)}
                onpress={(event, zone) =>
                  zone === 'comp'
                    ? onCompPress(event, track.id, lane, clip.id)
                    : onClipPress(event, clip.id, track.id, zone)}
                onselect={(additive) => onClipSelect(clip.id, additive)}
                onmenu={(event) => onClipMenu(event, clip.id)}
                onrename={() => {}}
              />
            {/each}
            {#if comp?.range && comp.trackId === track.id && comp.lane === lane}
              <div
                class="comp-range"
                style:left="{pxAtBeat(comp.range.startBeat)}px"
                style:width="{pxAtBeat(comp.range.endBeat) - pxAtBeat(comp.range.startBeat)}px"
              ></div>
            {/if}
          </div>
        {/each}
      {/if}
    {/each}

    {#if project.loop}
      <div
        class="loop-band"
        class:loop={project.loopEnabled}
        class:punch={project.punchEnabled}
        style:left="calc(var(--header-width) + {pxAtBeat(project.loop.startBeat)}px)"
        style:width="{pxAtBeat(project.loop.endBeat) - pxAtBeat(project.loop.startBeat)}px"
      ></div>
    {/if}
    <div class="playhead" style:translate="{playheadPx}px 0" data-testid="playhead"></div>
  </div>

  {#if menu}
    <ContextMenu
      x={menu.x}
      y={menu.y}
      items={menu.items}
      label={menu.label ?? 'Clip'}
      onclose={() => (menu = null)}
    />
  {/if}
  {#if marquee?.rect}
    <div
      class="marquee"
      style:left="{marquee.rect.left}px"
      style:top="{marquee.rect.top}px"
      style:width="{marquee.rect.right - marquee.rect.left}px"
      style:height="{marquee.rect.bottom - marquee.rect.top}px"
      data-testid="marquee"
    ></div>
  {/if}

  {#if project.tracks.length === 0}
    <div class="empty" data-testid="empty-session">
      <h2>This session is empty</h2>
      <p>Add a track to start. What do you want to make?</p>
      <div class="kind-cards">
        {#each kinds as kind (kind)}
          <button
            type="button"
            onclick={() => addTrackOfKind(kind)}
            data-testid={`empty-add-${kind}`}
          >
            <Icon name={TRACK_KIND_ICONS[kind]} size={26} />
            <strong>{TRACK_KINDS[kind].label}</strong>
            <small>{TRACK_KINDS[kind].description}</small>
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .timeline {
    --header-width: 15rem;
    --loop-height: 14px;
    --ruler-height: 28px;
    --tempo-lane-height: 36px;
    --row-height: 84px;
    --take-height: 56px;

    position: relative;
    overflow: auto;
    background: var(--dw-bg);
  }

  .grid {
    position: relative;
    display: grid;
    grid-template-columns: var(--header-width) var(--lane-width);
    grid-auto-rows: auto;
    grid-template-rows: var(--loop-height) var(--ruler-height) var(--tempo-lane-height);
    width: max-content;
  }

  /* The header column stays put while the lanes scroll sideways, and the
     ruler row stays put while the tracks scroll vertically. */
  .corner,
  .tempo-header,
  .header-cell {
    position: sticky;
    left: 0;
    z-index: 3;
    border-right: 1px solid var(--dw-border);
    border-bottom: 1px solid var(--dw-border-soft);
  }

  .loop-corner {
    position: sticky;
    top: 0;
    left: 0;
    z-index: 7;
    background: var(--dw-panel);
    padding: 0 0.5rem;
    border-right: 1px solid var(--dw-border);
    font-size: 0.62rem;
    line-height: var(--loop-height);
    color: var(--dw-text-dim);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .corner,
  .ruler {
    position: sticky;
    top: var(--loop-height);
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
  }

  .tempo-header,
  .tempo-lane {
    position: sticky;
    top: calc(var(--loop-height) + var(--ruler-height));
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
  }

  .tempo-header {
    z-index: 5;
    display: flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0 0.4rem;
  }

  .tempo-header button {
    padding: 0.15rem 0.45rem;
    font-size: 0.72rem;
  }

  .tempo-lane {
    z-index: 4;
  }

  .marker {
    position: absolute;
    height: 16px;
    padding: 0 4px 0 5px;
    border: 0;
    border-left: 2px solid var(--dw-text-dim);
    border-radius: 0 3px 3px 0;
    background: var(--dw-bg);
    font-family: var(--dw-mono);
    font-size: 0.66rem;
    line-height: 16px;
    color: var(--dw-text-dim);
    white-space: nowrap;
  }

  .marker.tempo {
    top: 1px;
  }

  .marker.meter {
    bottom: 1px;
  }

  .marker:hover,
  .marker.selected {
    border-left-color: var(--dw-accent);
    color: var(--dw-accent);
  }

  /* Above the tempo header too: the Add track menu opens down over it. */
  .corner {
    z-index: 6;
    display: flex;
    align-items: center;
    padding: 0 0.4rem;
  }

  .ruler {
    z-index: 4;
    cursor: pointer;
    background-color: var(--dw-panel);
  }

  /* One per constant tempo-and-meter stretch; the ruler shows bar lines only. */
  .grid-lines {
    position: absolute;
    top: 0;
    bottom: 0;
    pointer-events: none;
    background-image:
      linear-gradient(to right, var(--dw-border) 1px, transparent 1px),
      linear-gradient(to right, var(--dw-border-soft) 1px, transparent 1px);
    background-size:
      var(--bar-px) 100%,
      var(--beat-px) 100%;
    background-position-x: var(--phase-px);
  }

  .ruler .grid-lines {
    background-image: linear-gradient(to right, var(--dw-border-strong) 1px, transparent 1px);
    background-size: var(--bar-px) 100%;
  }

  .bar-number {
    position: absolute;
    bottom: 4px;
    padding-left: 4px;
    font-family: var(--dw-mono);
    font-size: 0.68rem;
    color: var(--dw-text-dim);
  }

  /* While dragging, the whole timeline shows the drag's cursor. */
  .timeline.dragging,
  .timeline.dragging :global(*) {
    cursor: grabbing !important;
  }

  .header-cell,
  .lane {
    box-sizing: border-box;
    height: var(--row-height);
  }

  .lane {
    position: relative;
    border-bottom: 1px solid var(--dw-border-soft);
    background-color: color-mix(in srgb, var(--track-color) 4%, var(--dw-bg));
  }

  .lane-hint {
    position: absolute;
    left: 0.75rem;
    top: 50%;
    transform: translateY(-50%);
    font-size: 0.75rem;
    color: var(--dw-text-dim, #8a90a0);
    pointer-events: none;
    white-space: nowrap;
  }

  .lane.drop-target {
    outline: 2px dashed var(--dw-accent);
    outline-offset: -2px;
  }

  .lane.silenced {
    background-color: var(--dw-bg);
    opacity: 0.5;
  }

  .take-header {
    position: sticky;
    left: 0;
    z-index: 3;
    box-sizing: border-box;
    height: var(--take-height);
    padding: 0 0.6rem 0 1.6rem;
    border-left: 4px solid color-mix(in srgb, var(--track-color) 50%, transparent);
    border-right: 1px solid var(--dw-border);
    border-bottom: 1px solid var(--dw-border-soft);
    background: var(--dw-panel);
    font-size: 0.7rem;
    line-height: var(--take-height);
    color: var(--dw-text-dim);
  }

  .take-lane {
    position: relative;
    box-sizing: border-box;
    height: var(--take-height);
    border-bottom: 1px solid var(--dw-border-soft);
    background-color: color-mix(in srgb, var(--track-color) 2%, var(--dw-bg));
    cursor: text;
  }

  .take-lane.silenced {
    opacity: 0.5;
  }

  /* In client px, like the pointer it follows. */
  .marquee {
    position: fixed;
    z-index: 10;
    background: color-mix(in srgb, var(--dw-accent) 15%, transparent);
    border: 1px solid var(--dw-accent);
    pointer-events: none;
  }

  .comp-range {
    position: absolute;
    top: 0;
    bottom: 0;
    z-index: 1;
    background: color-mix(in srgb, var(--dw-accent) 22%, transparent);
    border-inline: 1px solid var(--dw-accent);
    pointer-events: none;
  }

  /* The loop region across the lanes, below the ruler rows. */
  .loop-band {
    position: absolute;
    top: calc(var(--loop-height) + var(--ruler-height) + var(--tempo-lane-height));
    bottom: 0;
    z-index: 1;
    background: color-mix(in srgb, var(--dw-text-dim) 6%, transparent);
    pointer-events: none;
  }

  .loop-band.loop {
    background: color-mix(in srgb, var(--dw-warn) 8%, transparent);
  }

  .loop-band.punch {
    background: color-mix(in srgb, var(--dw-danger) 8%, transparent);
  }

  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--header-width);
    z-index: 2;
    width: 2px;
    margin-left: -1px;
    background: var(--dw-accent);
    pointer-events: none;
  }

  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    padding: 3rem 1rem;
    text-align: center;
  }

  .empty h2 {
    margin: 0;
    font-size: 1.05rem;
  }

  .empty p {
    margin: 0 0 0.8rem;
    color: var(--dw-text-dim);
    font-size: 0.85rem;
  }

  .kind-cards {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
    justify-content: center;
  }

  .kind-cards button {
    width: 12rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    padding: 1rem 0.8rem;
    background: var(--dw-panel);
    border-radius: 8px;
  }

  .kind-cards button:hover {
    border-color: var(--dw-accent);
    color: var(--dw-accent);
  }

  .kind-cards small {
    color: var(--dw-text-dim);
    font-size: 0.72rem;
  }
</style>

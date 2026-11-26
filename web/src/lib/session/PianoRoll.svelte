<script lang="ts">
  // The piano roll (ADR-0019 §3): a bottom panel that edits the notes of one
  // note clip. It edits the project document and nothing else; the engine
  // hears the notes through the same table swap as everything else, so what
  // you see is what plays. A gesture is drawn from a `NoteDrag` while the
  // pointer is down and committed as one undo step on release.
  //
  // Click empty grid to add a note (drag to set its length), drag a note to
  // move it, drag its right end to resize, Delete removes the selected
  // notes, and the velocity lane under the grid sets loudness. The keys A–L
  // (and W E T Y U O) play the instrument while the panel has focus, Z and X
  // change octave.
  import { tick } from 'svelte';
  import { engineStore } from '../audio/engine-store.svelte';
  import type { Note, Project } from '../project/model';
  import { TempoMap } from '../project/tempo';
  import { editNotes } from './actions';
  import {
    GRIDS,
    MAX_PITCH,
    applyDrag,
    beatToX,
    gridHeight,
    hitTest,
    isBlackKey,
    keyToPitch,
    pitchName,
    pitchToY,
    snapToGrid,
    velocityAt,
    xToBeat,
    yToPitch,
    type NoteDrag,
    type RollView,
  } from './piano-roll-math';
  import { pianoRoll } from './piano-roll.svelte';
  import { snap } from './snap.svelte';

  let { project }: { project: Project } = $props();

  const ROW_PX = 14;
  const GUTTER_PX = 64;
  const RULER_PX = 20;
  const VELOCITY_PX = 64;
  /** Pointer travel before a press on a note becomes a drag, so a click can just select. */
  const DRAG_THRESHOLD_PX = 3;

  const found = $derived.by(() => {
    for (const track of project.tracks) {
      const clip = track.clips.find((c) => c.id === pianoRoll.clipId);
      if (clip) return { track, clip };
    }
    return null;
  });
  const clip = $derived(found?.clip);
  const track = $derived(found?.track);
  const clipNotes = $derived(clip?.notes ?? []);

  // Gone (deleted, or undone away): close rather than show a stale panel.
  $effect(() => {
    if (pianoRoll.clipId !== null && !found) pianoRoll.close();
  });

  const tempo = $derived(TempoMap.of(project));
  const view = $derived<RollView>({ pxPerBeat: pianoRoll.pxPerBeat, rowPx: ROW_PX });
  /** The snap grid in beats: off when the toolbar's Snap is off (Alt held bypasses it too). */
  function gridFor(event?: { altKey: boolean }): number {
    return snap.enabled && !event?.altKey ? pianoRoll.gridBeats : 0;
  }

  let selected = $state<string[]>([]);
  let drag = $state.raw<(NoteDrag & { gridBeats: number }) | null>(null);
  const notes = $derived(drag ? applyDrag(clipNotes, drag, drag.gridBeats) : clipNotes);

  // The grid reaches a few beats past the clip so there's room to extend it.
  const clipEndBeat = $derived(
    clip
      ? tempo.frameToBeat(
          tempo.beatToFrame(clip.startBeat, project.sampleRate) + clip.lengthFrames,
          project.sampleRate,
        )
      : 0,
  );
  const extentBeats = $derived(Math.max(16, Math.ceil(clipEndBeat) + 8));
  const widthPx = $derived(beatToX(extentBeats, view));

  const gridLines = $derived.by(() => {
    const lines: { beat: number; kind: 'bar' | 'beat' | 'sub' }[] = [];
    const step = pianoRoll.gridBeats > 0 ? pianoRoll.gridBeats : 1;
    // Sub-beat lines only when they're far enough apart to read.
    const showSub = step < 1 && step * view.pxPerBeat >= 10;
    for (let beat = 0; beat <= extentBeats + 1e-9; beat += showSub ? step : 1) {
      const bar = tempo.barBeat(beat);
      const isBar = bar.beat === 0 && bar.fraction < 1e-6;
      const isBeat = Math.abs(beat - Math.round(beat)) < 1e-9;
      lines.push({ beat, kind: isBar ? 'bar' : isBeat ? 'beat' : 'sub' });
    }
    return lines;
  });
  const barLabels = $derived(
    gridLines
      .filter((l) => l.kind === 'bar')
      .map((l) => ({ beat: l.beat, bar: tempo.barBeat(l.beat).bar + 1 })),
  );

  const playheadBeat = $derived(
    tempo.frameToBeat(engineStore.telemetry.playheadFrames, project.sampleRate),
  );

  let scroller = $state<HTMLDivElement>();
  let scrollX = $state(0);
  let gridEl = $state<HTMLDivElement>();

  // Open at the clip's notes, not at the top of a 128-key keyboard.
  $effect(() => {
    const id = pianoRoll.clipId;
    if (id === null) return;
    selected = [];
    void tick().then(() => {
      if (!scroller) return;
      const pitches = (clip?.notes ?? []).map((n) => n.pitch);
      const middle = pitches.length > 0 ? (Math.min(...pitches) + Math.max(...pitches)) / 2 : 60;
      scroller.scrollTop = Math.max(
        0,
        pitchToY(middle, view) - (scroller.clientHeight - RULER_PX) / 2,
      );
      scroller.scrollLeft = Math.max(0, beatToX((clip?.startBeat ?? 0) - 0.5, view));
    });
  });

  function pointAt(event: PointerEvent | MouseEvent): { beat: number; pitch: number } {
    const rect = gridEl!.getBoundingClientRect();
    return {
      beat: Math.max(0, xToBeat(event.clientX - rect.left, view)),
      pitch: yToPitch(event.clientY - rect.top, view),
    };
  }

  let press: {
    x: number;
    y: number;
    beat: number;
    pitch: number;
    /** The audition pitch to release when the pointer goes up. */
    sound: number | null;
    started: boolean;
    base: NoteDrag;
  } | null = null;

  function onGridDown(event: PointerEvent): void {
    if (event.button !== 0 || !clip || !track) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    const { beat, pitch } = pointAt(event);
    const hit = hitTest(notes, beat, pitch, view);
    const grid = gridFor(event);
    let base: NoteDrag;
    if (hit) {
      const additive = event.shiftKey || event.ctrlKey || event.metaKey;
      if (additive) {
        selected = selected.includes(hit.note.id)
          ? selected.filter((id) => id !== hit.note.id)
          : [...selected, hit.note.id];
      } else if (!selected.includes(hit.note.id)) {
        selected = [hit.note.id];
      }
      const group = clipNotes.filter((n) => selected.includes(n.id));
      const origin = group.length > 0 ? group : [hit.note];
      base =
        hit.zone === 'resize'
          ? { mode: 'resize', anchor: hit.note.id, origin, deltaBeats: 0 }
          : { mode: 'move', anchor: hit.note.id, origin, deltaBeats: 0, deltaPitch: 0 };
    } else {
      const start = snapToGrid(beat, grid > 0 ? grid : 0);
      const fresh: Note = {
        id: crypto.randomUUID(),
        pitch,
        startBeat: grid > 0 ? snapToGridDown(beat, grid) : start,
        lengthBeats: grid > 0 ? grid : 0.25,
        velocity: 0.8,
      };
      selected = [fresh.id];
      base = { mode: 'create', note: fresh, deltaBeats: 0 };
    }
    press = {
      x: event.clientX,
      y: event.clientY,
      beat,
      pitch,
      sound: hit?.note.pitch ?? pitch,
      started: false,
      base,
    };
    // Hear what you're pressing.
    if (track && press.sound !== null)
      void pianoRoll.noteOn(track.id, press.sound, hit?.note.velocity ?? 0.8);
    if (base.mode === 'create') drag = { ...base, gridBeats: grid };
    addEventListener('pointermove', onGridMove);
    addEventListener('pointerup', onGridUp);
    addEventListener('pointercancel', onGridCancel);
  }

  /** A new note starts on the grid line at or before the press, so a click lands where it looks. */
  function snapToGridDown(beat: number, grid: number): number {
    return Math.max(0, Math.floor(beat / grid + 1e-9) * grid);
  }

  function onGridMove(event: PointerEvent): void {
    if (!press) return;
    if (
      !press.started &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD_PX
    ) {
      return;
    }
    press.started = true;
    const grid = gridFor(event);
    const { beat, pitch } = pointAt(event);
    const base = press.base;
    const deltaBeats = beat - press.beat;
    if (base.mode === 'move') {
      drag = { ...base, deltaBeats, deltaPitch: pitch - press.pitch, gridBeats: grid };
    } else if (base.mode === 'resize' || base.mode === 'create') {
      drag = { ...base, deltaBeats, gridBeats: grid };
    }
  }

  function endPress(): void {
    removeEventListener('pointermove', onGridMove);
    removeEventListener('pointerup', onGridUp);
    removeEventListener('pointercancel', onGridCancel);
    if (press?.sound != null) pianoRoll.noteOff(press.sound);
    press = null;
  }

  function onGridCancel(): void {
    endPress();
    drag = null;
  }

  function onGridUp(): void {
    const done = drag;
    const was = press;
    endPress();
    drag = null;
    if (!clip || !done || !was) return;
    // A press on a note that never moved was a click: it selected, nothing to commit.
    if (done.mode !== 'create' && !was.started) return;
    const label =
      done.mode === 'create' ? 'Add note' : done.mode === 'resize' ? 'Resize notes' : 'Move notes';
    editNotes(clip.id, label, (list) => {
      list.splice(0, list.length, ...applyDrag(list, done, done.gridBeats));
    });
  }

  function deleteSelected(): void {
    if (!clip || selected.length === 0) return;
    const ids = new Set(selected);
    selected = [];
    editNotes(clip.id, ids.size === 1 ? 'Delete note' : 'Delete notes', (list) => {
      list.splice(0, list.length, ...list.filter((n) => !ids.has(n.id)));
    });
  }

  // ── Velocity lane ────────────────────────────────────────────────────────

  let velocityEl = $state<HTMLDivElement>();
  let velocityNote: { id: string; started: boolean } | null = null;

  function onVelocityDown(event: PointerEvent, note: Note): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    selected = [note.id];
    velocityNote = { id: note.id, started: true };
    setVelocity(event, note.id);
    addEventListener('pointermove', onVelocityMove);
    addEventListener('pointerup', onVelocityUp);
    addEventListener('pointercancel', onVelocityCancel);
  }

  function setVelocity(event: PointerEvent, id: string): void {
    const rect = velocityEl!.getBoundingClientRect();
    drag = {
      mode: 'velocity',
      id,
      velocity: Math.round(velocityAt(event.clientY - rect.top, rect.height) * 100) / 100,
      gridBeats: 0,
    };
  }

  function onVelocityMove(event: PointerEvent): void {
    if (velocityNote) setVelocity(event, velocityNote.id);
  }

  function stopVelocity(): void {
    removeEventListener('pointermove', onVelocityMove);
    removeEventListener('pointerup', onVelocityUp);
    removeEventListener('pointercancel', onVelocityCancel);
    velocityNote = null;
  }

  function onVelocityCancel(): void {
    stopVelocity();
    drag = null;
  }

  function onVelocityUp(): void {
    const done = drag;
    stopVelocity();
    drag = null;
    if (!clip || !done || done.mode !== 'velocity') return;
    editNotes(clip.id, 'Set velocity', (list) => {
      list.splice(0, list.length, ...applyDrag(list, done, 0));
    });
  }

  // ── Keyboard ─────────────────────────────────────────────────────────────

  let panel = $state<HTMLElement>();
  /** Physical key → the pitch it started, so the release stops that one even if the octave moved. */
  // Not reactive: nothing renders it.
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const keysDown = new Map<string, number>();

  function inPanel(target: EventTarget | null): boolean {
    return target instanceof Node && !!panel?.contains(target);
  }

  function isTextEntry(target: EventTarget | null): boolean {
    return (
      target instanceof HTMLInputElement ||
      target instanceof HTMLSelectElement ||
      target instanceof HTMLTextAreaElement
    );
  }

  // Captured on the window, ahead of the session's shortcuts: S, G and L are
  // keys of the piano here, and Delete means notes, not the whole clip.
  function onKeydown(event: KeyboardEvent): void {
    if (
      pianoRoll.clipId === null ||
      !track ||
      !inPanel(event.target) ||
      isTextEntry(event.target)
    ) {
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      deleteSelected();
      return;
    }
    if (event.key === 'Escape') {
      selected = [];
      return;
    }
    if (event.code === 'KeyZ' || event.code === 'KeyX') {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) pianoRoll.shiftOctave(event.code === 'KeyZ' ? -1 : 1);
      return;
    }
    const pitch = keyToPitch(event.code, pianoRoll.octave);
    if (pitch === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || keysDown.has(event.code)) return;
    keysDown.set(event.code, pitch);
    void pianoRoll.noteOn(track.id, pitch);
  }

  function onKeyup(event: KeyboardEvent): void {
    const pitch = keysDown.get(event.code);
    if (pitch === undefined) return;
    keysDown.delete(event.code);
    pianoRoll.noteOff(pitch);
  }

  function releaseKeys(): void {
    keysDown.clear();
    pianoRoll.releaseAll();
  }

  $effect(() => releaseKeys); // on unmount

  function onWheel(event: WheelEvent): void {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    pianoRoll.zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15);
  }

  const keys = Array.from({ length: MAX_PITCH + 1 }, (_, i) => MAX_PITCH - i);
</script>

<svelte:window onkeydowncapture={onKeydown} onkeyup={onKeyup} onblur={releaseKeys} />

{#if clip && track}
  <section
    class="roll"
    style:--track-color={track.color}
    style:--row-px="{ROW_PX}px"
    style:--gutter-px="{GUTTER_PX}px"
    aria-label="Piano roll"
    data-testid="piano-roll"
    data-clip-id={clip.id}
    bind:this={panel}
    tabindex="-1"
    onfocusout={(e) => {
      if (!panel?.contains(e.relatedTarget as Node | null)) releaseKeys();
    }}
  >
    <header>
      <span class="title">
        <strong>{track.name}</strong>
        <small>{clipNotes.length} {clipNotes.length === 1 ? 'note' : 'notes'}</small>
      </span>
      <label>
        Grid
        <select
          value={pianoRoll.gridBeats}
          onchange={(e) => (pianoRoll.gridBeats = Number(e.currentTarget.value))}
          aria-label="Piano roll grid"
          data-testid="roll-grid"
          disabled={!snap.enabled}
          title={snap.enabled ? 'Snap grid' : 'Snap is off (G)'}
        >
          {#each GRIDS as g (g.label)}
            <option value={g.beats}>{g.label}</option>
          {/each}
        </select>
      </label>
      <span class="group" role="group" aria-label="Zoom">
        <button type="button" onclick={() => pianoRoll.zoom(1 / 1.25)} aria-label="Zoom out"
          >−</button
        >
        <button type="button" onclick={() => pianoRoll.zoom(1.25)} aria-label="Zoom in">+</button>
      </span>
      <span class="group" role="group" aria-label="Octave">
        <button
          type="button"
          onclick={() => pianoRoll.shiftOctave(-1)}
          aria-label="Octave down (Z)"
          title="Octave down (Z)">Z</button
        >
        <output title="The octave the keys A–L play" data-testid="roll-octave"
          >C{pianoRoll.octave}</output
        >
        <button
          type="button"
          onclick={() => pianoRoll.shiftOctave(1)}
          aria-label="Octave up (X)"
          title="Octave up (X)">X</button
        >
      </span>
      <span class="hint">Play with A–L · Delete removes notes</span>
      <button
        type="button"
        class="close"
        onclick={() => pianoRoll.close()}
        aria-label="Close piano roll"
        data-testid="roll-close">✕</button
      >
    </header>

    <div class="body">
      <div
        class="scroller"
        bind:this={scroller}
        onscroll={(e) => (scrollX = e.currentTarget.scrollLeft)}
        onwheel={onWheel}
      >
        <div
          class="content"
          style:width="{GUTTER_PX + widthPx}px"
          style:height="{RULER_PX + gridHeight(view)}px"
        >
          <div class="ruler" style:width="{GUTTER_PX + widthPx}px">
            <span class="corner" style:width="{GUTTER_PX}px"></span>
            {#each barLabels as label (label.beat)}
              <span class="bar-label" style:left="{GUTTER_PX + beatToX(label.beat, view)}px"
                >{label.bar}</span
              >
            {/each}
          </div>

          <div class="gutter" aria-hidden="true">
            {#each keys as pitch (pitch)}
              <button
                type="button"
                tabindex="-1"
                class="key"
                class:black={isBlackKey(pitch)}
                class:sounding={pianoRoll.sounding[pitch]}
                style:top="{pitchToY(pitch, view)}px"
                onpointerdown={(e) => {
                  e.preventDefault();
                  panel?.focus({ preventScroll: true });
                  void pianoRoll.noteOn(track.id, pitch);
                  const up = () => {
                    pianoRoll.noteOff(pitch);
                    removeEventListener('pointerup', up);
                  };
                  addEventListener('pointerup', up);
                }}
                data-pitch={pitch}
              >
                {pitch % 12 === 0 ? pitchName(pitch) : ''}
              </button>
            {/each}
          </div>

          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div
            class="grid"
            bind:this={gridEl}
            style:left="{GUTTER_PX}px"
            style:top="{RULER_PX}px"
            style:width="{widthPx}px"
            style:height="{gridHeight(view)}px"
            style:--px-per-beat="{view.pxPerBeat}px"
            onpointerdown={onGridDown}
            tabindex="0"
            role="application"
            aria-label="Notes"
            data-testid="roll-grid-area"
          >
            {#each keys as pitch (pitch)}
              <i
                class="row"
                class:black={isBlackKey(pitch)}
                class:c={pitch % 12 === 0}
                style:top="{pitchToY(pitch, view)}px"
              ></i>
            {/each}
            {#each gridLines as line (line.beat)}
              <i class="line {line.kind}" style:left="{beatToX(line.beat, view)}px"></i>
            {/each}
            <i
              class="clip-span"
              style:left="{beatToX(clip.startBeat, view)}px"
              style:width="{beatToX(clipEndBeat - clip.startBeat, view)}px"
            ></i>
            {#each notes as note (note.id)}
              <div
                class="note"
                class:selected={selected.includes(note.id)}
                style:left="{beatToX(note.startBeat, view)}px"
                style:top="{pitchToY(note.pitch, view)}px"
                style:width="{Math.max(3, beatToX(note.lengthBeats, view))}px"
                style:opacity={0.45 + note.velocity * 0.55}
                title={`${pitchName(note.pitch)} · velocity ${Math.round(note.velocity * 127)}`}
                data-testid="roll-note"
                data-note-id={note.id}
                data-pitch={note.pitch}
                data-start={note.startBeat}
                data-length={note.lengthBeats}
              >
                <b></b>
              </div>
            {/each}
            <i class="playhead" style:left="{beatToX(playheadBeat, view)}px"></i>
          </div>
        </div>
      </div>

      <div class="velocity" style:height="{VELOCITY_PX}px">
        <span class="velocity-label" style:width="{GUTTER_PX}px">Velocity</span>
        <div class="velocity-clip">
          <div
            class="velocity-track"
            bind:this={velocityEl}
            style:width="{widthPx}px"
            style:translate="{-scrollX}px 0"
          >
            {#each gridLines.filter((l) => l.kind === 'bar') as line (line.beat)}
              <i class="line bar" style:left="{beatToX(line.beat, view)}px"></i>
            {/each}
            {#each notes as note (note.id)}
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div
                class="vbar"
                class:selected={selected.includes(note.id)}
                style:left="{beatToX(note.startBeat, view)}px"
                style:height="{note.velocity * 100}%"
                onpointerdown={(e) => onVelocityDown(e, note)}
                title={`velocity ${Math.round(note.velocity * 127)}`}
                data-testid="velocity-bar"
                data-velocity={note.velocity}
              ></div>
            {/each}
          </div>
        </div>
      </div>
    </div>
  </section>
{/if}

<style>
  .roll {
    display: flex;
    flex-direction: column;
    height: 19rem;
    min-height: 0;
    background: var(--dw-panel);
    border-top: 1px solid var(--dw-border-strong);
    outline: none;
  }

  header {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    padding: 0.3rem 0.7rem;
    border-bottom: 1px solid var(--dw-border);
    border-top: 2px solid var(--track-color);
    font-size: 0.78rem;
  }

  .title small {
    margin-left: 0.4rem;
    color: var(--dw-text-dim);
  }

  header label,
  .group {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    color: var(--dw-text-dim);
  }

  header select {
    padding: 0.1rem 0.3rem;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-radius: 4px;
  }

  .group button {
    min-width: 1.6rem;
    padding: 0.05rem 0.4rem;
  }

  .group output {
    min-width: 1.6rem;
    text-align: center;
    font-family: var(--dw-mono);
    color: var(--dw-text);
  }

  .hint {
    margin-left: auto;
    color: var(--dw-text-dim);
  }

  .close {
    padding: 0.05rem 0.45rem;
  }

  .body {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
  }

  .scroller {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: auto;
    background: var(--dw-bg);
  }

  .content {
    position: relative;
  }

  .ruler {
    position: sticky;
    top: 0;
    z-index: 4;
    height: 20px;
    background: var(--dw-panel-alt);
    border-bottom: 1px solid var(--dw-border);
  }

  .corner {
    position: sticky;
    left: 0;
    z-index: 5;
    display: block;
    height: 100%;
    background: var(--dw-panel-alt);
    border-right: 1px solid var(--dw-border);
  }

  .bar-label {
    position: absolute;
    top: 3px;
    padding-left: 4px;
    font-size: 0.66rem;
    font-family: var(--dw-mono);
    color: var(--dw-text-dim);
  }

  .gutter {
    position: sticky;
    left: 0;
    z-index: 3;
    width: var(--gutter-px);
    height: 0;
  }

  .key {
    position: absolute;
    left: 0;
    box-sizing: border-box;
    width: var(--gutter-px);
    height: var(--row-px);
    padding: 0 4px 0 0;
    border: 0;
    border-bottom: 1px solid #c9ccd4;
    border-radius: 0;
    background: #e7e9ee;
    color: #3a3f4d;
    font-size: 0.6rem;
    text-align: right;
    line-height: var(--row-px);
    cursor: pointer;
  }

  .key.black {
    width: 70%;
    background: #1b1d25;
    border-bottom-color: #000;
    color: #1b1d25;
  }

  .key.sounding {
    background: var(--track-color);
    color: #000;
  }

  .grid {
    position: absolute;
    outline: none;
    cursor: crosshair;
    touch-action: none;
    user-select: none;
  }

  .row {
    position: absolute;
    left: 0;
    right: 0;
    height: var(--row-px);
    border-bottom: 1px solid var(--dw-border-soft);
    pointer-events: none;
  }

  .row.black {
    background: rgba(0, 0, 0, 0.22);
  }

  .row.c {
    border-bottom-color: var(--dw-border-strong);
  }

  .line {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    pointer-events: none;
    background: var(--dw-border-soft);
  }

  .line.beat {
    background: var(--dw-border);
  }

  .line.bar {
    background: var(--dw-border-strong);
  }

  .clip-span {
    position: absolute;
    top: 0;
    bottom: 0;
    pointer-events: none;
    background: color-mix(in srgb, var(--track-color) 7%, transparent);
    border-left: 1px solid color-mix(in srgb, var(--track-color) 60%, transparent);
    border-right: 1px solid color-mix(in srgb, var(--track-color) 60%, transparent);
  }

  .note {
    position: absolute;
    box-sizing: border-box;
    height: var(--row-px);
    padding: 1px;
    cursor: grab;
  }

  .note b {
    display: block;
    width: 100%;
    height: 100%;
    background: var(--track-color);
    border: 1px solid color-mix(in srgb, var(--track-color) 55%, black);
    border-radius: 2px;
    box-sizing: border-box;
  }

  .note.selected b {
    background: color-mix(in srgb, var(--track-color) 60%, white);
    border-color: var(--dw-text);
  }

  .note:hover {
    cursor: grab;
  }

  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    background: var(--dw-danger);
    pointer-events: none;
    z-index: 2;
  }

  .velocity {
    display: flex;
    flex: none;
    border-top: 1px solid var(--dw-border);
    background: var(--dw-panel);
  }

  .velocity-label {
    flex: none;
    padding: 4px;
    font-size: 0.66rem;
    color: var(--dw-text-dim);
    border-right: 1px solid var(--dw-border);
  }

  .velocity-clip {
    position: relative;
    flex: 1;
    overflow: hidden;
  }

  .velocity-track {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
  }

  .vbar {
    position: absolute;
    bottom: 0;
    width: 7px;
    margin-left: -1px;
    cursor: ns-resize;
    background: color-mix(in srgb, var(--track-color) 80%, white);
    border-radius: 2px 2px 0 0;
  }

  .vbar.selected {
    background: var(--dw-text);
  }
</style>

<script lang="ts">
  // Piano roll dock. A slim bar at the bottom of the session; clicking it
  // slides the roll up, and the expand button takes it to full screen.
  // Notes live on the selected instrument track and go through undo.
  import { sessionStore } from '../project/session-store.svelte';
  import { addNote, changeNote, removeNotes } from '../project/edits';
  import type { MidiNote, Project } from '../project/model';
  import {
    GRID_DIVISIONS,
    MAX_PITCH,
    MIN_PITCH,
    clampPitch,
    isBlackKey,
    moveNote,
    pitchName,
    resizeNote,
  } from './piano-roll-notes';

  type Mode = 'closed' | 'open' | 'full';

  let { project, mode = $bindable('closed') }: { project: Project; mode?: Mode } = $props();

  const ROW = 16;
  const BEAT_PX = 48;
  const BARS = 8;
  const TOTAL_BEATS = BARS * 4;
  const pitches = Array.from({ length: MAX_PITCH - MIN_PITCH + 1 }, (_, i) => MAX_PITCH - i);

  const noteTracks = $derived(project.tracks.filter((t) => t.kind !== 'audio'));
  let pickedTrackId = $state<string | null>(null);
  const track = $derived(noteTracks.find((t) => t.id === pickedTrackId) ?? noteTracks[0] ?? null);
  // A drag previews on `live` and commits one edit on release.
  let live = $state<MidiNote | null>(null);
  const notes = $derived((track?.notes ?? []).map((n) => (live && live.id === n.id ? live : n)));

  let selected = $state<string | null>(null);
  let division = $state(4);
  let lastLength = 1;
  let held = $state<number | null>(null);
  let scroller: HTMLDivElement | undefined = $state();

  // Open scrolled to middle C rather than the top of the range.
  $effect(() => {
    if (mode !== 'closed' && scroller && scroller.scrollTop === 0) {
      scroller.scrollTop = (MAX_PITCH - 72) * ROW;
    }
  });

  function toggle(): void {
    mode = mode === 'closed' ? 'open' : 'closed';
  }

  function toggleFull(): void {
    mode = mode === 'full' ? 'open' : 'full';
  }

  function addAt(event: PointerEvent): void {
    if (event.button !== 0 || !track) return;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const beat = (event.clientX - rect.left) / BEAT_PX;
    const pitch = MAX_PITCH - Math.floor((event.clientY - rect.top) / ROW);
    const start = Math.min(
      Math.max(0, Math.floor(beat * division) / division),
      TOTAL_BEATS - lastLength,
    );
    const note: MidiNote = {
      id: crypto.randomUUID(),
      pitch: clampPitch(pitch),
      beat: start,
      length: lastLength,
    };
    sessionStore.apply(addNote(track.id, note));
    selected = note.id;
  }

  function drag(event: PointerEvent, note: MidiNote, kind: 'move' | 'resize'): void {
    if (event.button !== 0 || !track) return;
    event.stopPropagation();
    selected = note.id;
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = { ...note };
    const trackId = track.id;

    const onMove = (e: PointerEvent): void => {
      const db = (e.clientX - startX) / BEAT_PX;
      live =
        kind === 'move'
          ? moveNote(origin, db, -Math.round((e.clientY - startY) / ROW), division, TOTAL_BEATS)
          : resizeNote(origin, db, division, TOTAL_BEATS);
    };
    const onUp = (): void => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
      const final = live;
      live = null;
      if (!final) return;
      lastLength = final.length;
      const edit = changeNote(project, trackId, final.id, final);
      if (edit) sessionStore.apply(edit);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  }

  function removeNote(id: string): void {
    if (!track) return;
    const edit = removeNotes(project, track.id, [id]);
    if (edit) sessionStore.apply(edit);
    if (selected === id) selected = null;
  }

  function clearAll(): void {
    if (!track) return;
    const edit = removeNotes(
      project,
      track.id,
      (track.notes ?? []).map((n) => n.id),
    );
    if (edit) sessionStore.apply(edit);
    selected = null;
  }

  function onKeydown(event: KeyboardEvent): void {
    if (mode === 'closed') return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      mode = mode === 'full' ? 'open' : 'closed';
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && selected !== null) {
      event.stopPropagation();
      event.preventDefault();
      removeNote(selected);
    }
  }
</script>

<!-- Capture phase: the session's own Delete/Space shortcuts must not see these keys. -->
<svelte:window onkeydowncapture={onKeydown} />

<section class="roll {mode}" data-testid="piano-roll" aria-label="Piano roll">
  <header class="bar">
    <button
      type="button"
      class="tab"
      aria-expanded={mode !== 'closed'}
      onclick={toggle}
      data-testid="piano-roll-toggle"
    >
      <span class="chev" class:up={mode === 'closed'}>⌄</span>
      Piano roll
      {#if notes.length > 0}<span class="count">{notes.length}</span>{/if}
    </button>
    {#if mode !== 'closed'}
      {#if noteTracks.length > 0}
        <label class="grid-pick">
          Track
          <select
            value={track?.id}
            onchange={(e) => ((pickedTrackId = e.currentTarget.value), (selected = null))}
          >
            {#each noteTracks as t (t.id)}
              <option value={t.id}>{t.name}</option>
            {/each}
          </select>
        </label>
      {/if}
      <label class="grid-pick">
        Grid
        <select bind:value={division}>
          {#each GRID_DIVISIONS as d (d)}
            <option value={d}>{d === 1 ? '1/4' : `1/${d * 4}`}</option>
          {/each}
        </select>
      </label>
      <button
        type="button"
        disabled={selected === null}
        onclick={() => selected !== null && removeNote(selected)}
      >
        Delete note
      </button>
      <button type="button" disabled={notes.length === 0} onclick={clearAll}> Clear </button>
      <span class="hint"
        >Click to add · drag to move · drag right edge to resize · Esc to close</span
      >
      <button
        type="button"
        class="full-btn"
        onclick={toggleFull}
        aria-label={mode === 'full' ? 'Exit full screen' : 'Full screen'}
        data-testid="piano-roll-full"
      >
        {mode === 'full' ? '⤡ Restore' : '⤢ Full screen'}
      </button>
    {/if}
  </header>

  <div class="body" inert={mode === 'closed'}>
    {#if !track}
      <p class="empty">Add an instrument or drum track to write notes.</p>
    {:else}
      <div class="scroller" bind:this={scroller}>
        <div class="inner" style:height="{pitches.length * ROW}px">
          <div class="keys">
            {#each pitches as p (p)}
              <button
                type="button"
                class="key"
                class:black={isBlackKey(p)}
                class:held={held === p}
                style:height="{ROW}px"
                onpointerdown={() => (held = p)}
                onpointerup={() => (held = null)}
                onpointerleave={() => (held = null)}
                aria-label={pitchName(p)}
              >
                {#if p % 12 === 0}{pitchName(p)}{/if}
              </button>
            {/each}
          </div>
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            class="grid"
            style:width="{TOTAL_BEATS * BEAT_PX}px"
            style:--row="{ROW}px"
            style:--beat="{BEAT_PX}px"
            style:--sub="{BEAT_PX / division}px"
            onpointerdown={addAt}
          >
            {#each pitches as p (p)}
              {#if isBlackKey(p)}
                <div
                  class="lane-black"
                  style:top="{(MAX_PITCH - p) * ROW}px"
                  style:height="{ROW}px"
                ></div>
              {/if}
            {/each}
            {#each notes as n (n.id)}
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div
                class="note"
                class:selected={selected === n.id}
                style:left="{n.beat * BEAT_PX}px"
                style:top="{(MAX_PITCH - n.pitch) * ROW}px"
                style:width="{n.length * BEAT_PX}px"
                style:height="{ROW}px"
                onpointerdown={(e) => drag(e, n, 'move')}
                ondblclick={() => removeNote(n.id)}
              >
                <span class="label">{pitchName(n.pitch)}</span>
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <span class="handle" onpointerdown={(e) => drag(e, n, 'resize')}></span>
              </div>
            {/each}
          </div>
        </div>
      </div>
    {/if}
  </div>
</section>

<style>
  .roll {
    display: flex;
    flex-direction: column;
    background: var(--dw-panel);
    border-top: 1px solid var(--dw-border-strong);
    /* The slide: height animates between the three modes. */
    height: 2.2rem;
    flex: none;
    transition: height 260ms cubic-bezier(0.22, 0.8, 0.3, 1);
    overflow: hidden;
  }

  .roll.open {
    height: 45%;
  }

  .roll.full {
    height: 100%;
    /* Covers the timeline and toolbar area of the session. */
    position: absolute;
    inset: 0;
    z-index: 20;
  }

  .bar {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0 0.6rem;
    height: 2.2rem;
    flex: none;
    background: var(--dw-panel-alt);
    border-bottom: 1px solid var(--dw-border-soft);
    font-size: 0.78rem;
  }

  .tab {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    border: none;
    background: none;
    font-weight: 600;
  }

  .chev {
    display: inline-block;
    transition: transform 200ms;
  }

  .chev.up {
    transform: rotate(180deg);
  }

  .count {
    background: var(--dw-accent);
    color: #fff;
    border-radius: 999px;
    padding: 0 0.4rem;
    font-size: 0.68rem;
  }

  .grid-pick {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    color: var(--dw-text-dim);
  }

  .hint {
    color: var(--dw-text-dim);
    margin-left: auto;
    font-size: 0.72rem;
  }

  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }

  .empty {
    margin: auto;
    color: var(--dw-text-dim);
    font-size: 0.85rem;
  }

  .scroller {
    flex: 1;
    overflow: auto;
  }

  .inner {
    display: flex;
    position: relative;
    min-width: min-content;
  }

  .keys {
    position: sticky;
    left: 0;
    z-index: 2;
    width: 3.6rem;
    flex: none;
    background: #e9ebf0;
  }

  .key {
    display: block;
    width: 100%;
    padding: 0 0.3rem;
    border: none;
    border-bottom: 1px solid #c9ccd6;
    border-radius: 0;
    background: #f4f5f8;
    color: #444;
    font-size: 0.62rem;
    text-align: right;
    box-sizing: border-box;
  }

  .key.black {
    background: #20232c;
    width: 62%;
    border-bottom-color: #000;
  }

  .key.held {
    background: var(--dw-accent);
  }

  .grid {
    position: relative;
    flex: none;
    cursor: crosshair;
    background-color: var(--dw-bg);
    background-image:
      linear-gradient(to right, var(--dw-border) 1px, transparent 1px),
      linear-gradient(to right, var(--dw-border-soft) 1px, transparent 1px),
      linear-gradient(to bottom, var(--dw-border-soft) 1px, transparent 1px);
    background-size:
      calc(var(--beat) * 4) 100%,
      var(--sub) 100%,
      100% var(--row);
  }

  .lane-black {
    position: absolute;
    left: 0;
    right: 0;
    background: rgb(255 255 255 / 0.03);
    pointer-events: none;
  }

  .note {
    position: absolute;
    box-sizing: border-box;
    background: var(--dw-accent);
    border: 1px solid #fff3;
    border-radius: 3px;
    cursor: grab;
    overflow: hidden;
    touch-action: none;
  }

  .note.selected {
    background: #7aa8ff;
    outline: 2px solid #fff;
    outline-offset: -2px;
    z-index: 1;
  }

  .label {
    font-size: 0.6rem;
    padding-left: 0.25rem;
    color: #fff;
    pointer-events: none;
  }

  .handle {
    position: absolute;
    right: 0;
    top: 0;
    bottom: 0;
    width: 6px;
    cursor: ew-resize;
  }

  @media (prefers-reduced-motion: reduce) {
    .roll,
    .chev {
      transition: none;
    }
  }
</style>

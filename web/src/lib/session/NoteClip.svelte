<script lang="ts">
  // A note clip on an instrument track's lane (ADR-0019 §3): a box at its
  // timeline position with a miniature of its notes in place of a waveform.
  // Pressing it selects it and starts a drag (the middle moves it with its
  // notes, either edge trims it and crops them); double-clicking it (or
  // Enter) opens the piano roll on it.
  import type { Clip } from '../project/model';
  import type { ClipZone } from './clip-drag';
  import { pitchName } from './piano-roll-math';

  let {
    clip,
    startFrame,
    pxPerFrame,
    lengthBeats,
    selected,
    open = false,
    onpress,
    onselect,
    onmenu,
    onopen,
  }: {
    clip: Clip;
    /** `clip.startBeat` resolved through the tempo map. */
    startFrame: number;
    pxPerFrame: number;
    /** The clip's length in beats, which the miniature's x-axis is in. */
    lengthBeats: number;
    selected: boolean;
    /** The piano roll is showing this clip. */
    open?: boolean;
    /** A press on the clip, with the part of it that was pressed. */
    onpress: (event: PointerEvent, zone: ClipZone) => void;
    /** Enter on the focused clip: select it (shift, ctrl or cmd adds). */
    onselect: (additive: boolean) => void;
    onmenu: (event: MouseEvent) => void;
    onopen: () => void;
  } = $props();

  /** Trim handle width at each end; a narrow clip keeps half of itself to grab. */
  const EDGE_PX = 6;
  let zone = $state<ClipZone>('move');

  function zoneAt(event: PointerEvent): ClipZone {
    const x = event.clientX - (event.currentTarget as HTMLElement).getBoundingClientRect().left;
    if (x < edgePx) return 'trim-start';
    if (x > widthPx - edgePx) return 'trim-end';
    return 'move';
  }

  const widthPx = $derived(Math.max(2, clip.lengthFrames * pxPerFrame));
  const edgePx = $derived(Math.min(EDGE_PX, widthPx / 4));
  const notes = $derived(clip.notes ?? []);
  // The miniature spans the notes' own pitch range (at least an octave) so a
  // melody fills the box instead of hugging one edge.
  const range = $derived.by(() => {
    const pitches = notes.map((n) => n.pitch);
    const lo = Math.min(...pitches);
    const hi = Math.max(...pitches);
    const pad = Math.max(0, 12 - (hi - lo));
    return { lo: lo - Math.floor(pad / 2), span: Math.max(12, hi - lo) + 1 };
  });
  const label = $derived(clip.name ?? 'Notes');
  const summary = $derived(
    notes.length === 1 ? `1 note, ${pitchName(notes[0].pitch)}` : `${notes.length} notes`,
  );
</script>

<div
  class="clip note-clip"
  class:selected
  class:open
  class:muted={clip.muted}
  data-zone={zone}
  style:left="{startFrame * pxPerFrame}px"
  style:width="{widthPx}px"
  title={`${label}: ${summary}${clip.muted ? ' (muted)' : ''}`}
  role="button"
  tabindex="0"
  aria-pressed={selected}
  aria-label={`Note clip ${label}, ${summary}${clip.muted ? ', muted' : ''}`}
  onpointermove={(event) => {
    if (event.buttons === 0) zone = zoneAt(event);
  }}
  onpointerdown={(event) => {
    if (event.button !== 0) return;
    event.preventDefault(); // no text selection or focus-scroll
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    onpress(event, zoneAt(event));
  }}
  onclick={(event) => event.stopPropagation()}
  ondblclick={(event) => {
    event.stopPropagation();
    onopen();
  }}
  onkeydown={(event) => {
    if (event.key === 'Enter' && event.target === event.currentTarget) {
      if (event.shiftKey || event.ctrlKey || event.metaKey) onselect(true);
      else onopen();
    }
  }}
  oncontextmenu={(event) => {
    event.preventDefault();
    event.stopPropagation();
    onmenu(event);
  }}
  data-testid="clip"
  data-clip-id={clip.id}
  data-note-clip="true"
  data-note-count={notes.length}
>
  <span class="name">{label}</span>
  <div class="notes" aria-hidden="true">
    {#each notes as note (note.id)}
      <i
        style:left="{(Math.max(0, note.startBeat - clip.startBeat) / lengthBeats) * 100}%"
        style:width="{Math.max(1, (note.lengthBeats / lengthBeats) * widthPx)}px"
        style:top="{((range.lo + range.span - 1 - note.pitch) / range.span) * 100}%"
        style:height="{100 / range.span}%"
      ></i>
    {/each}
  </div>
</div>

<style>
  .clip {
    position: absolute;
    top: 4px;
    bottom: 4px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    overflow: hidden;
    text-align: left;
    background: color-mix(in srgb, var(--track-color) 35%, var(--dw-panel));
    border: 1px solid color-mix(in srgb, var(--track-color) 70%, black);
    border-radius: 4px;
  }

  .clip[data-zone='move'] {
    cursor: grab;
  }

  .clip[data-zone='trim-start'],
  .clip[data-zone='trim-end'] {
    cursor: ew-resize;
  }

  .clip:focus-visible {
    outline: 2px solid var(--dw-accent);
    outline-offset: 1px;
  }

  .clip.muted {
    opacity: 0.45;
  }

  .clip.selected {
    border-color: var(--dw-text);
    box-shadow: 0 0 0 1px var(--dw-text);
  }

  .clip.open:not(.selected) {
    border-color: var(--dw-accent);
  }

  .name {
    padding: 1px 4px;
    overflow: hidden;
    font-size: 0.66rem;
    white-space: nowrap;
    text-overflow: ellipsis;
    background: color-mix(in srgb, var(--track-color) 60%, black);
  }

  .notes {
    position: relative;
    flex: 1;
    min-height: 0;
    margin: 3px 0;
  }

  .notes i {
    position: absolute;
    box-sizing: border-box;
    min-height: 2px;
    background: color-mix(in srgb, var(--dw-text) 85%, var(--track-color));
    border-radius: 1px;
  }
</style>

<script lang="ts">
  // One clip on a lane: a box at its timeline position with the asset's
  // waveform drawn from the decoder's peaks. Pressing it selects it and may
  // start a drag: its outer edges trim, the rest moves (ADR-0013 §4). The
  // Timeline runs the drag; this reports where it started.
  //
  // On a take lane (ADR-0015 §4) the name strip moves the clip and the
  // body below it chooses a comp range instead; the parts that other
  // clips cover are dimmed.
  import { sessionAudio } from '../audio/session-audio.svelte';
  import { validateName, type Asset, type Clip } from '../project/model';
  import type { ClipZone } from './clip-drag';

  let {
    clip,
    asset,
    startFrame,
    pxPerFrame,
    selected,
    renaming = false,
    onLane = false,
    covered = [],
    onpress,
    onselect,
    onmenu,
    onrename,
  }: {
    clip: Clip;
    asset: Asset | undefined;
    /** `clip.startBeat` resolved through the tempo map. */
    startFrame: number;
    pxPerFrame: number;
    selected: boolean;
    /** Shows a name field in place of the label. */
    renaming?: boolean;
    /** Drawn on a take lane: the body comps rather than moves. */
    onLane?: boolean;
    /** The parts that don't play, in px from the clip's left edge. */
    covered?: { left: number; width: number }[];
    onpress: (event: PointerEvent, zone: ClipZone | 'comp') => void;
    /** Enter on the focused clip; `additive` with Shift or Ctrl/Cmd. */
    onselect: (additive: boolean) => void;
    /** Right-click, the Menu key or Shift+F10. */
    onmenu: (event: MouseEvent) => void;
    /** A new name, `undefined` for the asset's own, or `null` when cancelled. */
    onrename: (name: string | undefined | null) => void;
  } = $props();

  /** Trim handle width at each end; a narrow clip keeps half of itself to grab. */
  const EDGE_PX = 6;

  /** Frames per `[min, max]` pair in the peaks (`PEAK_FRAMES` in oxidaw-project's audio.rs). */
  const PEAK_FRAMES = 256;
  /** Canvas backing-store width cap; a longer clip's waveform is stretched. Browsers limit canvas size. */
  const MAX_CANVAS_PX = 8192;
  const HEIGHT_PX = 48;

  const widthPx = $derived(Math.max(2, clip.lengthFrames * pxPerFrame));
  const label = $derived(clip.name ?? asset?.name ?? '');
  const edgePx = $derived(Math.min(EDGE_PX, widthPx / 4));
  /** How much of it plays, for tests and styling. */
  const playing = $derived(
    covered.length === 0
      ? 'all'
      : covered.reduce((sum, part) => sum + part.width, 0) >= widthPx - 0.5
        ? 'none'
        : 'part',
  );
  let zone = $state<ClipZone | 'comp'>('move');

  function zoneAt(event: PointerEvent): ClipZone | 'comp' {
    const x = event.clientX - (event.currentTarget as HTMLElement).getBoundingClientRect().left;
    if (x < edgePx) return 'trim-start';
    if (x > widthPx - edgePx) return 'trim-end';
    if (onLane && !(event.target as Element).closest('.name')) return 'comp';
    return 'move';
  }

  function commitRename(input: HTMLInputElement): void {
    const name = input.value.trim();
    if (name === '') onrename(undefined);
    else onrename(validateName('clip name', name) === null ? name : null);
  }
  const assetState = $derived(sessionAudio.assets[clip.assetId]);
  const peaks = $derived(sessionAudio.peaks[clip.assetId]);
  const canvasWidth = $derived(Math.min(MAX_CANVAS_PX, Math.ceil(widthPx)));

  let canvas = $state<HTMLCanvasElement>();

  $effect(() => {
    if (!canvas || !peaks) return;
    drawWaveform(canvas, peaks, clip.offsetFrames, clip.lengthFrames, canvasWidth);
  });

  function drawWaveform(
    target: HTMLCanvasElement,
    data: Float32Array,
    offset: number,
    length: number,
    columns: number,
  ): void {
    const ctx = target.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, columns, HEIGHT_PX);
    ctx.fillStyle = 'rgba(231, 233, 238, 0.75)';
    const blocks = data.length / 2;
    const mid = HEIGHT_PX / 2;
    const framesPerColumn = length / columns;
    for (let x = 0; x < columns; x++) {
      const first = Math.floor((offset + x * framesPerColumn) / PEAK_FRAMES);
      const last = Math.min(
        blocks,
        Math.max(first + 1, Math.ceil((offset + (x + 1) * framesPerColumn) / PEAK_FRAMES)),
      );
      let min = 0;
      let max = 0;
      for (let b = first; b < last; b++) {
        min = Math.min(min, data[b * 2]);
        max = Math.max(max, data[b * 2 + 1]);
      }
      const top = mid - Math.min(1, max) * mid;
      const bottom = mid - Math.max(-1, min) * mid;
      ctx.fillRect(x, top, 1, Math.max(1, bottom - top));
    }
  }
</script>

<!-- A div, not a button: it holds the rename field while renaming. -->
<div
  class="clip"
  class:selected
  class:muted={clip.muted}
  data-zone={zone}
  style:left="{startFrame * pxPerFrame}px"
  style:width="{widthPx}px"
  title={clip.muted ? `${label} (muted)` : label}
  role="button"
  tabindex="0"
  aria-pressed={selected}
  aria-label={`Clip ${label}${clip.muted ? ', muted' : ''}`}
  onpointermove={(event) => {
    if (event.buttons === 0) zone = zoneAt(event);
  }}
  onpointerdown={(event) => {
    if (event.button !== 0 || renaming) return;
    event.preventDefault(); // no text selection or focus-scroll while dragging
    (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    onpress(event, zoneAt(event));
  }}
  onclick={(event) => {
    // The lane underneath clears the selection on click.
    event.stopPropagation();
  }}
  onkeydown={(event) => {
    if (event.key === 'Enter' && event.target === event.currentTarget) {
      onselect(event.shiftKey || event.ctrlKey || event.metaKey);
    }
  }}
  oncontextmenu={(event) => {
    event.preventDefault();
    event.stopPropagation();
    onmenu(event);
  }}
  data-testid="clip"
  data-clip-id={clip.id}
  data-lane={clip.lane}
  data-playing={onLane ? playing : undefined}
  data-asset-status={assetState?.status ?? 'loading'}
>
  {#if renaming}
    <!-- svelte-ignore a11y_autofocus -->
    <input
      class="rename"
      value={label}
      maxlength="100"
      aria-label="Clip name"
      autofocus
      onpointerdown={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') commitRename(e.currentTarget);
        else if (e.key === 'Escape') onrename(null);
      }}
      onblur={(e) => commitRename(e.currentTarget)}
      data-testid="clip-rename"
    />
  {:else}
    <span class="name">
      {#if sessionAudio.dropouts.has(clip.assetId)}
        <span
          class="dropout"
          title="Audio was lost while recording this take; the gaps are silent"
          data-testid="clip-dropout">⚠</span
        >
      {/if}
      {label}
    </span>
  {/if}
  {#each covered as part (part.left)}
    <div class="covered" style:left="{part.left}px" style:width="{part.width}px"></div>
  {/each}
  {#if assetState?.status === 'error'}
    <span class="problem" title={assetState.message}>Audio unavailable</span>
  {:else}
    <canvas bind:this={canvas} width={canvasWidth} height={HEIGHT_PX}></canvas>
  {/if}
</div>

<style>
  .clip {
    position: absolute;
    top: 4px;
    bottom: 4px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    padding: 0;
    overflow: hidden;
    text-align: left;
    background: color-mix(in srgb, var(--track-color) 35%, var(--dw-panel));
    border: 1px solid color-mix(in srgb, var(--track-color) 70%, black);
    border-radius: 4px;
  }

  .clip[data-zone='move'] {
    cursor: grab;
  }

  .clip[data-zone='comp'] {
    cursor: text;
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

  .clip.muted .name {
    text-decoration: line-through;
  }

  .rename {
    margin: 0;
    padding: 0 3px;
    font-size: 0.66rem;
    border: 1px solid var(--dw-accent);
    border-radius: 0;
    background: var(--dw-bg);
    color: var(--dw-text);
  }

  .clip.selected {
    border-color: var(--dw-text);
    box-shadow: 0 0 0 1px var(--dw-text);
  }

  .name {
    padding: 1px 4px;
    overflow: hidden;
    font-size: 0.66rem;
    white-space: nowrap;
    text-overflow: ellipsis;
    background: color-mix(in srgb, var(--track-color) 60%, black);
  }

  .covered {
    position: absolute;
    top: 0;
    bottom: 0;
    background: color-mix(in srgb, var(--dw-bg) 60%, transparent);
    pointer-events: none;
  }

  .dropout {
    color: var(--dw-warn);
  }

  canvas {
    flex: 1;
    width: 100%;
    min-height: 0;
  }

  .problem {
    padding: 2px 4px;
    font-size: 0.66rem;
    color: var(--dw-danger);
  }
</style>

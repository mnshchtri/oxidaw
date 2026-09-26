<script lang="ts">
  // One clip on a lane: a box at its timeline position with the asset's
  // waveform drawn from the decoder's peaks. Clicking selects it.
  import { sessionAudio } from '../audio/session-audio.svelte';
  import type { Asset, Clip } from '../project/model';
  import { selection } from './selection.svelte';

  let {
    clip,
    trackId,
    asset,
    startFrame,
    pxPerFrame,
  }: {
    clip: Clip;
    trackId: string;
    asset: Asset | undefined;
    /** `clip.startBeat` resolved through the tempo map. */
    startFrame: number;
    pxPerFrame: number;
  } = $props();

  /** Frames per `[min, max]` pair in the peaks (`PEAK_FRAMES` in oxidaw-project's audio.rs). */
  const PEAK_FRAMES = 256;
  /** Canvas backing-store width cap; a longer clip's waveform is stretched. Browsers limit canvas size. */
  const MAX_CANVAS_PX = 8192;
  const HEIGHT_PX = 48;

  const widthPx = $derived(Math.max(2, clip.lengthFrames * pxPerFrame));
  const selected = $derived(selection.clipId === clip.id);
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

<button
  type="button"
  class="clip"
  class:selected
  style:left="{startFrame * pxPerFrame}px"
  style:width="{widthPx}px"
  title={asset?.name}
  aria-pressed={selected}
  aria-label={`Clip ${asset?.name ?? ''}`}
  onclick={(event) => {
    // The lane underneath clears the selection on click.
    event.stopPropagation();
    selection.current = { kind: 'clip', trackId, clipId: clip.id };
  }}
  data-testid="clip"
  data-asset-status={assetState?.status ?? 'loading'}
>
  <span class="name">
    {#if sessionAudio.dropouts.has(clip.assetId)}
      <span
        class="dropout"
        title="Audio was lost while recording this take; the gaps are silent"
        data-testid="clip-dropout">⚠</span
      >
    {/if}
    {asset?.name}
  </span>
  {#if assetState?.status === 'error'}
    <span class="problem" title={assetState.message}>Audio unavailable</span>
  {:else}
    <canvas bind:this={canvas} width={canvasWidth} height={HEIGHT_PX}></canvas>
  {/if}
</button>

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

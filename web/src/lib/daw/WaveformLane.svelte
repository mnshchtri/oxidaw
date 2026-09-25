<script lang="ts">
  // Canvas-rendered waveform lane, driven by the deterministic mock-peak
  // generator in mock-data.ts. This is the seam that gets swapped for real
  // decoded-audio peaks at M2 (ADR-0004/ADR-0005) — callers only need a
  // `seed` + `color`, so the swap is just a different peaks source.
  import { onMount } from 'svelte';
  import { generateWaveformPeaks } from '../mock-data';

  let { seed, color }: { seed: number; color: string } = $props();

  let canvasEl: HTMLCanvasElement | undefined = $state();
  let resizeObserver: ResizeObserver | undefined;

  function draw() {
    if (!canvasEl) return;
    const ctx = canvasEl.getContext('2d');
    if (!ctx) return; // no 2D canvas backend (e.g. happy-dom in unit tests)

    const dpr = window.devicePixelRatio || 1;
    const { width, height } = canvasEl.getBoundingClientRect();
    if (width === 0 || height === 0) return;

    canvasEl.width = Math.max(1, Math.floor(width * dpr));
    canvasEl.height = Math.max(1, Math.floor(height * dpr));
    // setTransform (not scale) so repeated draw() calls on resize don't
    // compound the DPR scale onto a context that persists across calls.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const peakCount = Math.max(40, Math.floor(width / 3));
    const peaks = generateWaveformPeaks(seed, peakCount);
    const mid = height / 2;
    const barWidth = width / peaks.length;

    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 6;
    ctx.globalAlpha = 0.7;

    peaks.forEach((p, i) => {
      const barHeight = Math.max(1, p * mid * 0.88);
      const x = i * barWidth;
      ctx.fillRect(x, mid - barHeight, Math.max(1, barWidth - 1), barHeight * 2);
    });
  }

  onMount(() => {
    draw();
    if (typeof ResizeObserver !== 'undefined' && canvasEl) {
      resizeObserver = new ResizeObserver(() => draw());
      resizeObserver.observe(canvasEl);
    }
    return () => resizeObserver?.disconnect();
  });
</script>

<canvas bind:this={canvasEl} class="waveform" aria-hidden="true"></canvas>

<style>
  .waveform {
    display: block;
    width: 100%;
    height: 100%;
  }
</style>

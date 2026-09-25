<script lang="ts">
  // Animated mock spectral analyzer. Layered sine curves + noise stand in for
  // real FFT data until the telemetry ring (ADR-0002) feeds actual analyzer
  // frames from the audio engine — likely M2/M3 once metering exists.
  import { onMount } from 'svelte';
  import { SPECTRAL_DB_LABELS, SPECTRAL_FREQ_LABELS } from '../mock-data';
  import Icon from './Icon.svelte';

  let canvasEl: HTMLCanvasElement | undefined = $state();
  let raf = 0;
  let t = 0;
  let lastDraw = 0;

  const LAYERS = [
    { amp: 0.3, freq: 1.3, speed: 0.6, offset: 0, color: 'rgba(255, 176, 32, 0.55)' },
    { amp: 0.22, freq: 2.1, speed: -0.4, offset: 1.7, color: 'rgba(255, 110, 60, 0.5)' },
    { amp: 0.15, freq: 3.4, speed: 0.9, offset: 3.1, color: 'rgba(255, 214, 110, 0.4)' },
  ];

  function draw() {
    if (!canvasEl) return;
    const ctx = canvasEl.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const { width, height } = canvasEl.getBoundingClientRect();
    if (width === 0 || height === 0) return;

    canvasEl.width = Math.max(1, Math.floor(width * dpr));
    canvasEl.height = Math.max(1, Math.floor(height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    for (const layer of LAYERS) {
      ctx.beginPath();
      ctx.moveTo(0, height);
      const points = 64;
      for (let i = 0; i <= points; i++) {
        const nx = i / points;
        const x = nx * width;
        const noise = Math.sin(nx * 37 + t * 2.3 + layer.offset) * 0.03;
        const y =
          height * 0.88 -
          Math.sin(nx * Math.PI * layer.freq + t * layer.speed + layer.offset) *
            height *
            layer.amp -
          noise * height;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(width, height);
      ctx.closePath();
      ctx.fillStyle = layer.color;
      ctx.fill();
    }
  }

  function tick(now: number) {
    // Throttle to ~24fps — plenty smooth for a background visualization and
    // easier on CPU than a full rAF-rate redraw.
    if (now - lastDraw > 1000 / 24) {
      t += 0.05;
      draw();
      lastDraw = now;
    }
    raf = requestAnimationFrame(tick);
  }

  onMount(() => {
    draw();
    if (typeof requestAnimationFrame === 'function') {
      raf = requestAnimationFrame(tick);
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
    };
  });
</script>

<section class="spectral" aria-label="High-resolution Spectral Analyzer">
  <header>
    <h2>High-resolution Spectral Analyzer</h2>
    <div class="tools">
      <button type="button" class="tool-btn" aria-label="Download analyzer snapshot">
        <Icon name="download" size={13} />
      </button>
      <button type="button" class="tool-btn" aria-label="Expand analyzer">
        <Icon name="expand" size={13} />
      </button>
    </div>
  </header>

  <div class="canvas-wrap">
    <canvas bind:this={canvasEl} aria-hidden="true"></canvas>
    <div class="db-scale" aria-hidden="true">
      {#each SPECTRAL_DB_LABELS as db (db)}
        <span>{db}</span>
      {/each}
    </div>
  </div>

  <div class="freq-scale" aria-hidden="true">
    {#each SPECTRAL_FREQ_LABELS as f (f)}
      <span>{f}</span>
    {/each}
  </div>
</section>

<style>
  .spectral {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--dw-panel);
    border-left: 1px solid var(--dw-border);
    padding: 0.5rem;
  }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 0.4rem;
  }

  h2 {
    margin: 0;
    font-size: 0.68rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--dw-text-dim);
    font-weight: 600;
    line-height: 1.2;
    max-width: 70%;
  }

  .tools {
    display: flex;
    gap: 0.2rem;
  }

  .tool-btn {
    width: 22px;
    height: 22px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 4px;
    border: 1px solid var(--dw-border);
    background: var(--dw-panel-alt);
    color: var(--dw-text-dim);
    cursor: pointer;
  }

  .tool-btn:hover {
    color: var(--dw-text);
  }

  .tool-btn:focus-visible {
    outline: 2px solid var(--dw-accent-vocals);
    outline-offset: 1px;
  }

  .canvas-wrap {
    position: relative;
    flex: 1;
    min-height: 0;
    background: #0a0b10;
    border: 1px solid var(--dw-border-soft);
    border-radius: 6px;
    overflow: hidden;
  }

  canvas {
    display: block;
    width: 100%;
    height: 100%;
  }

  .db-scale {
    position: absolute;
    top: 4px;
    right: 4px;
    bottom: 4px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    font-family: var(--dw-mono);
    font-size: 0.6rem;
    color: var(--dw-text-dim);
    text-align: right;
  }

  .freq-scale {
    display: flex;
    justify-content: space-between;
    font-family: var(--dw-mono);
    font-size: 0.6rem;
    color: var(--dw-text-dim);
    padding: 0.3rem 0.1rem 0;
  }
</style>

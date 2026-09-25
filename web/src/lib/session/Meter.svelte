<script lang="ts">
  // A stereo peak meter drawn on a canvas. It reads sessionAudio.meters
  // (the engine's per-block peaks) on its own animation frame instead of
  // through Svelte state: 60 updates a second of nothing but pixels.
  // The engine already applies the ballistics (peak hold, 20 dB/s fall —
  // ADR-0009 §3), so this only draws what it reads.
  import { sessionAudio } from '../audio/session-audio.svelte';

  let {
    trackId,
    orientation = 'vertical',
    label,
  }: {
    /** The track to show, or `null` for master. */
    trackId: string | null;
    orientation?: 'vertical' | 'horizontal';
    label: string;
  } = $props();

  const FLOOR_DB = -60;
  const CEILING_DB = 6;

  let canvas: HTMLCanvasElement;

  function toDb(linear: number): number {
    return linear > 0 ? 20 * Math.log10(linear) : -Infinity;
  }

  function fraction(db: number): number {
    return Math.min(1, Math.max(0, (db - FLOOR_DB) / (CEILING_DB - FLOOR_DB)));
  }

  $effect(() => {
    const id = trackId;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const shown = [FLOOR_DB, FLOOR_DB];
    let reported = '';
    let handle = requestAnimationFrame(function frame() {
      // Looked up every frame: a track gets its engine slot only once the
      // engine runs, and the slot map isn't reactive state.
      const slot = id === null ? -1 : sessionAudio.slotOf(id);
      for (const ch of [0, 1]) {
        // Entry 0 is master, entry 1 + slot a track.
        const db =
          slot === undefined ? FLOOR_DB : toDb(sessionAudio.meters[(1 + slot) * 2 + ch] ?? 0);
        shown[ch] = Math.max(db, FLOOR_DB);
      }
      draw(ctx, shown);
      // The rounded level in dB, for tests; the DOM is only
      // touched when it changes.
      const text = `${Math.round(Math.max(shown[0], shown[1]))}`;
      if (text !== reported) {
        reported = text;
        canvas.dataset.levelDb = text;
      }
      handle = requestAnimationFrame(frame);
    });
    return () => cancelAnimationFrame(handle);
  });

  function draw(ctx: CanvasRenderingContext2D, shown: number[]): void {
    const { width, height } = canvas;
    ctx.clearRect(0, 0, width, height);
    const vertical = orientation === 'vertical';
    const zeroDb = fraction(0);
    for (const ch of [0, 1]) {
      const f = fraction(shown[ch]);
      ctx.fillStyle = shown[ch] >= 0 ? '#ff5c7a' : shown[ch] >= -6 ? '#ffb020' : '#4ade80';
      if (vertical) {
        const w = width / 2 - 1;
        ctx.fillRect(ch * (w + 2), height * (1 - f), w, height * f);
      } else {
        const h = height / 2 - 1;
        ctx.fillRect(0, ch * (h + 2), width * f, h);
      }
    }
    // A tick at 0 dB.
    ctx.fillStyle = '#8890a4';
    if (vertical) ctx.fillRect(0, height * (1 - zeroDb), width, 1);
    else ctx.fillRect(width * zeroDb, 0, 1, height);
  }
</script>

<canvas
  bind:this={canvas}
  class="meter {orientation}"
  width={orientation === 'vertical' ? 10 : 120}
  height={orientation === 'vertical' ? 120 : 6}
  title={label}
  aria-hidden="true"
  data-testid="level-meter"
></canvas>

<style>
  .meter {
    background: var(--dw-bg);
    border-radius: 2px;
  }

  .vertical {
    width: 10px;
    height: 7.5rem;
  }

  .horizontal {
    width: 100%;
    height: 6px;
  }
</style>

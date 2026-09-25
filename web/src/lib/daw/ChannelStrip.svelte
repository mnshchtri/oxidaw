<script lang="ts">
  // One mixer channel strip. Parameterized by mock data today; M3 swaps the
  // static EQ knobs for real effect-parameter controls (see Knob.svelte).
  // The meter is the one exception as of M1: when the caller passes a
  // non-null `liveLevel` (MixerPanel does this for channel ch-1 only,
  // sourced from the real engine's RMS telemetry via engine-store.svelte.ts)
  // this strip shows that real level and a "LIVE" badge instead of the
  // randomized decay simulation every other channel still uses — those stay
  // mock until M2 gives every channel a real signal to meter.
  import { onMount, onDestroy, untrack } from 'svelte';
  import type { MixerChannel } from '../mock-data';
  import Knob from './Knob.svelte';

  let { channel, liveLevel = null }: { channel: MixerChannel; liveLevel?: number | null } =
    $props();

  // Seed local, user-adjustable strip state from the mock channel once —
  // deliberately not tracked, since these become independent UI state from
  // here on (dragging the fader shouldn't be clobbered by the prop).
  let fader = $state(untrack(() => channel.fader));
  let muted = $state(untrack(() => channel.muted));
  let soloed = $state(untrack(() => channel.soloed));
  let eqValues = $state(untrack(() => channel.eq.map((band) => band.value)));
  let meter = $state(untrack(() => channel.fader * 0.5));

  let meterTimer: ReturnType<typeof setInterval> | undefined;

  onMount(() => {
    meterTimer = setInterval(() => {
      if (liveLevel !== null) return; // real telemetry drives `meter` via the $effect below instead.
      const target = muted ? 0 : fader * (0.45 + Math.random() * 0.5);
      meter += (target - meter) * 0.35;
    }, 120);
  });

  onDestroy(() => {
    if (meterTimer) clearInterval(meterTimer);
  });

  // Reflect real telemetry directly (no smoothing simulation needed — the
  // engine's own telemetry is already per-block real data).
  $effect(() => {
    if (liveLevel !== null) {
      meter = muted ? 0 : liveLevel;
    }
  });

  function formatEq(v: number): string {
    const sign = v >= 0 ? '+' : '-';
    return `${sign}${String(Math.abs(v)).padStart(2, '0')}`;
  }

  const faderColor = $derived(channel.active ? 'var(--dw-accent-active)' : channel.color);
</script>

<div
  class="strip"
  class:active={channel.active}
  style={`--ch-color:${channel.color}; --fader-color:${faderColor}`}
>
  <div class="ch-name">
    {channel.name}
    {#if liveLevel !== null}
      <span
        class="live-badge"
        data-testid="channel-live-badge"
        title="Driven by real engine telemetry">LIVE</span
      >
    {/if}
  </div>

  <button type="button" class="insert">
    <span>{channel.insert}</span>
    <span aria-hidden="true">▾</span>
  </button>

  <div class="eq">
    <div class="eq-title">EQ</div>
    <div class="knob-grid">
      {#each channel.eq as band, i (band.label)}
        <Knob
          label={`${channel.name} ${band.label}`}
          bind:value={eqValues[i]}
          color={channel.color}
        />
      {/each}
    </div>
    <div class="eq-readouts">
      {#each eqValues as v, i (channel.eq[i].label)}
        <span class="readout">{formatEq(v)}</span>
      {/each}
    </div>
  </div>

  <div class="fader-section">
    <input
      type="range"
      class="fader"
      min="0"
      max="100"
      bind:value={fader}
      aria-label={`${channel.name} fader`}
    />
    <div class="meter" aria-hidden="true">
      <div class="meter-mask" style={`height:${100 - meter}%`}></div>
    </div>
  </div>

  <div class="ch-bottom">
    <button
      type="button"
      class="ms-btn"
      class:active={muted}
      aria-pressed={muted}
      aria-label={muted ? `Unmute ${channel.name}` : `Mute ${channel.name}`}
      onclick={() => (muted = !muted)}
    >
      M
    </button>
    <button
      type="button"
      class="ms-btn solo"
      class:active={soloed}
      aria-pressed={soloed}
      aria-label={soloed ? `Unsolo ${channel.name}` : `Solo ${channel.name}`}
      onclick={() => (soloed = !soloed)}
    >
      S
    </button>
    <span class="db-readout">{channel.db}</span>
  </div>
</div>

<style>
  .strip {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    width: 100px;
    padding: 0.5rem 0.4rem 0.6rem;
    background: var(--dw-panel);
    border: 1px solid var(--dw-border);
    border-radius: 8px;
  }

  .strip.active {
    border-color: var(--dw-accent-active);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--dw-accent-active) 40%, transparent);
  }

  .ch-name {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--ch-color);
  }

  .live-badge {
    font-size: 0.52rem;
    font-weight: 700;
    letter-spacing: 0.04em;
    padding: 0.05rem 0.25rem;
    border-radius: 3px;
    background: var(--dw-accent-active);
    color: #04220f;
  }

  .insert {
    width: 100%;
    font-size: 0.62rem;
    padding: 0.2rem 0.3rem;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-radius: 4px;
    color: var(--dw-text-dim);
    display: flex;
    align-items: center;
    justify-content: space-between;
    cursor: pointer;
  }

  .insert:focus-visible {
    outline: 2px solid var(--dw-accent-vocals);
  }

  .eq {
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.25rem;
  }

  .eq-title {
    font-size: 0.58rem;
    letter-spacing: 0.08em;
    color: var(--dw-text-dim);
  }

  .knob-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 0.3rem;
    justify-items: center;
  }

  .eq-readouts {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 0.3rem;
    width: 100%;
  }

  .readout {
    font-family: var(--dw-mono);
    font-size: 0.58rem;
    color: var(--dw-text-dim);
    text-align: center;
  }

  .fader-section {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    height: 120px;
    padding: 0.4rem 0;
  }

  .fader {
    writing-mode: vertical-lr;
    direction: rtl;
    appearance: slider-vertical;
    width: 6px;
    height: 100%;
    accent-color: var(--fader-color);
    cursor: pointer;
  }

  .meter {
    width: 8px;
    height: 100%;
    border-radius: 3px;
    background: linear-gradient(
      to top,
      #3ddc5a 0%,
      #3ddc5a 55%,
      #e7d23d 55%,
      #e7d23d 80%,
      #e5543f 80%,
      #e5543f 100%
    );
    position: relative;
    overflow: hidden;
    border: 1px solid var(--dw-border-soft);
  }

  /* Covers the unlit portion of the gradient from the top, so only the
     bottom `meter`% (the current level) reads as lit. */
  .meter-mask {
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    background: var(--dw-panel-alt);
    transition: height 0.12s linear;
  }

  .ch-bottom {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    width: 100%;
    justify-content: center;
  }

  .ms-btn {
    width: 18px;
    height: 18px;
    font-size: 0.62rem;
    border-radius: 3px;
    border: 1px solid var(--dw-border);
    background: transparent;
    color: var(--dw-text-dim);
    cursor: pointer;
  }

  .ms-btn.active {
    background: #ff5c5c;
    border-color: #ff5c5c;
    color: #2a0000;
  }

  .ms-btn.solo.active {
    background: var(--dw-accent-vocals);
    border-color: var(--dw-accent-vocals);
    color: #201203;
  }

  .ms-btn:focus-visible {
    outline: 2px solid var(--dw-accent-vocals);
    outline-offset: 1px;
  }

  .db-readout {
    font-family: var(--dw-mono);
    font-size: 0.58rem;
    color: var(--dw-text-dim);
    margin-left: 0.2rem;
  }
</style>

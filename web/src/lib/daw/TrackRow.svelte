<script lang="ts">
  import { untrack } from 'svelte';
  import type { Track } from '../mock-data';
  import { TIMELINE_BAR_COUNT } from '../mock-data';
  import WaveformLane from './WaveformLane.svelte';

  let { track }: { track: Track } = $props();

  // Seed local, user-toggleable mute/solo state from the mock track once —
  // deliberately not tracked, since these are meant to be independent UI
  // state from here on, not mirrors of the prop.
  let muted = $state(untrack(() => track.muted));
  let soloed = $state(untrack(() => track.soloed));

  function clipStyle(startBar: number, lengthBars: number): string {
    const left = ((startBar - 1) / TIMELINE_BAR_COUNT) * 100;
    const width = (lengthBars / TIMELINE_BAR_COUNT) * 100;
    return `left:${left}%; width:${width}%;`;
  }
</script>

<div class="track-row">
  <div class="track-label" style={`--track-color:${track.color}`}>
    <span class="swatch" aria-hidden="true"></span>
    <span class="chip">{track.name}</span>
    <span class="track-number">{String(track.number).padStart(2, '0')}</span>
    <div class="mini-controls">
      <button
        type="button"
        class="mini-btn"
        class:active={muted}
        aria-pressed={muted}
        aria-label={muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
        onclick={() => (muted = !muted)}
      >
        M
      </button>
      <button
        type="button"
        class="mini-btn"
        class:active={soloed}
        aria-pressed={soloed}
        aria-label={soloed ? `Unsolo ${track.name}` : `Solo ${track.name}`}
        onclick={() => (soloed = !soloed)}
      >
        S
      </button>
    </div>
  </div>

  <div class="track-lane">
    <WaveformLane seed={track.clips[0]?.seed ?? track.number * 17} color={track.color} />
    <div class="clips">
      {#each track.clips as clip (clip.id)}
        <span
          class="clip-label"
          style={`${clipStyle(clip.startBar, clip.lengthBars)} --track-color:${track.color}`}
        >
          {clip.name}
        </span>
      {/each}
    </div>
  </div>
</div>

<style>
  .track-row {
    display: flex;
    align-items: stretch;
    flex: 1 1 0;
    min-height: 48px;
    border-bottom: 1px solid var(--dw-border-soft);
  }

  .track-label {
    flex: 0 0 168px;
    width: 168px;
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0 0.6rem;
    border-right: 1px solid var(--dw-border-soft);
    background: var(--dw-panel);
  }

  .swatch {
    width: 8px;
    height: 24px;
    border-radius: 3px;
    background: var(--track-color);
    box-shadow: 0 0 6px var(--track-color);
    flex-shrink: 0;
  }

  .chip {
    font-size: 0.75rem;
    color: var(--dw-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }

  .track-number {
    font-family: var(--dw-mono);
    font-size: 0.68rem;
    color: var(--dw-text-dim);
  }

  .mini-controls {
    display: flex;
    gap: 0.2rem;
  }

  .mini-btn {
    width: 16px;
    height: 16px;
    font-size: 0.6rem;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 3px;
    border: 1px solid var(--dw-border);
    background: transparent;
    color: var(--dw-text-dim);
    cursor: pointer;
  }

  .mini-btn.active {
    background: var(--track-color);
    border-color: var(--track-color);
    color: #12141c;
  }

  .mini-btn:focus-visible {
    outline: 2px solid var(--dw-accent-vocals);
    outline-offset: 1px;
  }

  .track-lane {
    position: relative;
    flex: 1;
    min-width: 0;
    background: linear-gradient(
      180deg,
      color-mix(in srgb, var(--dw-panel-alt) 92%, transparent),
      color-mix(in srgb, var(--dw-bg) 92%, transparent)
    );
  }

  .clips {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }

  .clip-label {
    position: absolute;
    top: 4px;
    font-size: 0.65rem;
    color: var(--dw-text);
    background: color-mix(in srgb, var(--track-color) 28%, #0d0f14 72%);
    border: 1px solid var(--track-color);
    border-radius: 4px;
    padding: 0.1rem 0.4rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: calc(100% - 4px);
  }
</style>

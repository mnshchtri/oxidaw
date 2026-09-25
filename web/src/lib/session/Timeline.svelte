<script lang="ts">
  // Arrangement view: bar ruler, one row per track (header + lane), and the
  // playhead. Lanes are empty until clips exist (M2 audio import, M7 MIDI);
  // the bar/beat grid is drawn with CSS gradients, not one element per line.
  import Icon from '../ui/Icon.svelte';
  import { secondsPerBar, TRACK_KINDS, type Project, type TrackKind } from '../project/model';
  import AddTrackMenu from './AddTrackMenu.svelte';
  import TrackHeader from './TrackHeader.svelte';
  import { addTrackOfKind, isAudible } from './actions';
  import { TRACK_KIND_ICONS } from './track-kind-icons';

  let { project, playheadSec }: { project: Project; playheadSec: number } = $props();

  const PX_PER_BAR = 120;
  const MIN_BARS = 32;

  const barSeconds = $derived(secondsPerBar(project));
  const playheadPx = $derived((playheadSec / barSeconds) * PX_PER_BAR);
  // Keep a few bars of room ahead of the playhead so it never runs off the grid.
  const barCount = $derived(Math.max(MIN_BARS, Math.ceil(playheadSec / barSeconds) + 8));
  const beatPx = $derived(PX_PER_BAR / project.timeSignature.numerator);
  const kinds = Object.keys(TRACK_KINDS) as TrackKind[];
</script>

<div
  class="timeline"
  style:--bar-px="{PX_PER_BAR}px"
  style:--beat-px="{beatPx}px"
  style:--lane-width="{barCount * PX_PER_BAR}px"
  data-testid="timeline"
>
  <div class="grid">
    <div class="corner">
      <AddTrackMenu onAdd={addTrackOfKind} />
    </div>
    <div class="ruler" aria-hidden="true">
      {#each { length: barCount }, i (i)}
        <span class="bar-number" style:left="{i * PX_PER_BAR}px">{i + 1}</span>
      {/each}
    </div>

    {#each project.tracks as track (track.id)}
      <div class="header-cell">
        <TrackHeader {track} />
      </div>
      <div
        class="lane"
        class:silenced={!isAudible(track, project.tracks)}
        style:--track-color={track.color}
        data-testid="track-lane"
      ></div>
    {/each}

    <div class="playhead" style:translate="{playheadPx}px 0" data-testid="playhead"></div>
  </div>

  {#if project.tracks.length === 0}
    <div class="empty" data-testid="empty-session">
      <h2>This session is empty</h2>
      <p>Add a track to start. What do you want to make?</p>
      <div class="kind-cards">
        {#each kinds as kind (kind)}
          <button
            type="button"
            onclick={() => addTrackOfKind(kind)}
            data-testid={`empty-add-${kind}`}
          >
            <Icon name={TRACK_KIND_ICONS[kind]} size={26} />
            <strong>{TRACK_KINDS[kind].label}</strong>
            <small>{TRACK_KINDS[kind].description}</small>
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .timeline {
    --header-width: 15rem;
    --ruler-height: 28px;
    --row-height: 76px;

    position: relative;
    overflow: auto;
    background: var(--dw-bg);
  }

  .grid {
    position: relative;
    display: grid;
    grid-template-columns: var(--header-width) var(--lane-width);
    grid-auto-rows: var(--row-height);
    grid-template-rows: var(--ruler-height);
    width: max-content;
  }

  /* The header column stays put while the lanes scroll sideways, and the
     ruler row stays put while the tracks scroll vertically. */
  .corner,
  .header-cell {
    position: sticky;
    left: 0;
    z-index: 3;
    border-right: 1px solid var(--dw-border);
    border-bottom: 1px solid var(--dw-border-soft);
  }

  .corner,
  .ruler {
    position: sticky;
    top: 0;
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
  }

  .corner {
    z-index: 5;
    display: flex;
    align-items: center;
    padding: 0 0.4rem;
  }

  .ruler {
    z-index: 4;
    background-color: var(--dw-panel);
    background-image: linear-gradient(to right, var(--dw-border-strong) 1px, transparent 1px);
    background-size: var(--bar-px) 100%;
  }

  .bar-number {
    position: absolute;
    bottom: 4px;
    padding-left: 4px;
    font-family: var(--dw-mono);
    font-size: 0.68rem;
    color: var(--dw-text-dim);
  }

  .lane {
    border-bottom: 1px solid var(--dw-border-soft);
    background-color: color-mix(in srgb, var(--track-color) 4%, var(--dw-bg));
    background-image:
      linear-gradient(to right, var(--dw-border) 1px, transparent 1px),
      linear-gradient(to right, var(--dw-border-soft) 1px, transparent 1px);
    background-size:
      var(--bar-px) 100%,
      var(--beat-px) 100%;
  }

  .lane.silenced {
    background-color: var(--dw-bg);
    opacity: 0.5;
  }

  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--header-width);
    z-index: 2;
    width: 2px;
    margin-left: -1px;
    background: var(--dw-accent);
    pointer-events: none;
  }

  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    padding: 3rem 1rem;
    text-align: center;
  }

  .empty h2 {
    margin: 0;
    font-size: 1.05rem;
  }

  .empty p {
    margin: 0 0 0.8rem;
    color: var(--dw-text-dim);
    font-size: 0.85rem;
  }

  .kind-cards {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
    justify-content: center;
  }

  .kind-cards button {
    width: 12rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    padding: 1rem 0.8rem;
    background: var(--dw-panel);
    border-radius: 8px;
  }

  .kind-cards button:hover {
    border-color: var(--dw-accent);
    color: var(--dw-accent);
  }

  .kind-cards small {
    color: var(--dw-text-dim);
    font-size: 0.72rem;
  }
</style>

<script lang="ts">
  import { TRACKS, TIMELINE_BAR_COUNT, PLAYHEAD_BAR } from '../mock-data';
  import TrackRow from './TrackRow.svelte';

  const bars = Array.from({ length: TIMELINE_BAR_COUNT }, (_, i) => i + 1);
  const LABEL_WIDTH = '168px';
  const playheadFraction = (PLAYHEAD_BAR - 1) / (TIMELINE_BAR_COUNT - 1);
</script>

<section class="timeline" aria-label="Multi-track Timeline">
  <h2>Multi-track Timeline</h2>

  <div class="timeline-body">
    <div class="ruler-row">
      <div class="ruler-spacer" style={`flex-basis:${LABEL_WIDTH}`}></div>
      <div class="ruler-ticks">
        {#each bars as bar (bar)}
          <div class="tick">
            <span>{String(bar).padStart(2, '0')}</span>
          </div>
        {/each}
      </div>
    </div>

    <div class="rows">
      {#each TRACKS as track (track.id)}
        <TrackRow {track} />
      {/each}
    </div>

    <div
      class="playhead"
      style={`left: calc(${LABEL_WIDTH} + (100% - ${LABEL_WIDTH}) * ${playheadFraction})`}
      aria-hidden="true"
    >
      <span class="flag"></span>
      <span class="line"></span>
    </div>
  </div>
</section>

<style>
  .timeline {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--dw-bg);
    border-right: 1px solid var(--dw-border);
    overflow: hidden;
  }

  h2 {
    margin: 0;
    padding: 0.6rem 0.75rem 0.4rem;
    font-size: 0.72rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dw-text-dim);
    font-weight: 600;
  }

  .timeline-body {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .ruler-row {
    display: flex;
    flex: 0 0 auto;
    height: 28px;
    border-bottom: 1px solid var(--dw-border);
    background: var(--dw-panel);
  }

  .ruler-spacer {
    flex: 0 0 168px;
    border-right: 1px solid var(--dw-border-soft);
  }

  .ruler-ticks {
    flex: 1;
    display: flex;
  }

  .tick {
    flex: 1;
    position: relative;
    padding-left: 4px;
    font-family: var(--dw-mono);
    font-size: 0.62rem;
    color: var(--dw-text-dim);
    display: flex;
    align-items: flex-end;
    padding-bottom: 3px;
  }

  .tick::before {
    content: '';
    position: absolute;
    left: 0;
    top: 6px;
    bottom: 0;
    width: 1px;
    background: var(--dw-border-soft);
  }

  .rows {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    /* Rows flex to fill the available vertical space (see .track-row);
       overflow-y is a fallback only, for pathologically short viewports
       where the min-height floor on rows can't all fit. */
    overflow-y: auto;
  }

  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 0;
  }

  .playhead .line {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 1px;
    background: #f2f4f8;
    box-shadow: 0 0 6px rgba(242, 244, 248, 0.6);
  }

  .playhead .flag {
    position: absolute;
    top: 0;
    left: 0;
    width: 8px;
    height: 10px;
    background: #f2f4f8;
    clip-path: polygon(0 0, 100% 0, 100% 50%, 0 100%);
  }
</style>

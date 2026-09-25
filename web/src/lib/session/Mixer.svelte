<script lang="ts">
  import type { Track } from '../project/model';
  import ChannelStrip from './ChannelStrip.svelte';
  import Meter from './Meter.svelte';
  import { isAudible } from './actions';

  let { tracks }: { tracks: Track[] } = $props();
</script>

<section class="mixer" aria-label="Mixer" data-testid="mixer">
  {#each tracks as track (track.id)}
    <ChannelStrip {track} audible={isAudible(track, tracks)} />
  {:else}
    <p class="empty">Add a track to see its channel here.</p>
  {/each}
  <div class="master" data-testid="master-strip">
    <span class="name">Master</span>
    <Meter trackId={null} label="Master level" />
  </div>
</section>

<style>
  .mixer {
    display: flex;
    gap: 0.4rem;
    padding: 0.6rem;
    overflow-x: auto;
    background: var(--dw-panel);
    border-top: 1px solid var(--dw-border);
  }

  .master {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.45rem;
    margin-left: auto;
    padding: 0.5rem 0.8rem;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-top: 3px solid var(--dw-accent);
    border-radius: 4px;
  }

  .master .name {
    font-size: 0.75rem;
    font-weight: 600;
  }

  .empty {
    margin: 0;
    font-size: 0.8rem;
    color: var(--dw-text-dim);
  }
</style>

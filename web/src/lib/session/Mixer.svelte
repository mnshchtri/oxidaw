<script lang="ts">
  import type { Track } from '../project/model';
  import ChannelStrip from './ChannelStrip.svelte';
  import { isAudible } from './actions';

  let { tracks }: { tracks: Track[] } = $props();
</script>

<section class="mixer" aria-label="Mixer" data-testid="mixer">
  {#each tracks as track (track.id)}
    <ChannelStrip {track} audible={isAudible(track, tracks)} />
  {:else}
    <p class="empty">Add a track to see its channel here.</p>
  {/each}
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

  .empty {
    margin: 0;
    font-size: 0.8rem;
    color: var(--dw-text-dim);
  }
</style>

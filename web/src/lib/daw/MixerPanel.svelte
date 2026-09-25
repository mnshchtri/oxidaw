<script lang="ts">
  import { MIXER_CHANNELS } from '../mock-data';
  import ChannelStrip from './ChannelStrip.svelte';
</script>

<footer class="mixer" aria-label="Mixer Panel">
  <h2>Mixer</h2>
  <div class="strips">
    {#each MIXER_CHANNELS as channel (channel.id)}
      <ChannelStrip {channel} />
    {/each}
  </div>
</footer>

<style>
  .mixer {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.5rem 0.75rem;
    background: var(--dw-panel);
    border-top: 1px solid var(--dw-border);
    overflow-x: auto;
  }

  h2 {
    margin: 0;
    flex: 0 0 auto;
    font-size: 0.68rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dw-text-dim);
    font-weight: 600;
    writing-mode: vertical-rl;
    transform: rotate(180deg);
  }

  .strips {
    display: flex;
    gap: 0.5rem;
    flex: 1;
    min-width: 0;
  }
</style>

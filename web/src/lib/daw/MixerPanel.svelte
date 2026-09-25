<script lang="ts">
  // Mixer channels are mock (see mock-data.ts header) with one exception:
  // channel ch-1's meter is wired to the real engine's RMS telemetry as of
  // M1 (see ChannelStrip.svelte's `liveLevel` prop and
  // engine-store.svelte.ts) — every other strip keeps its randomized decay
  // simulation until M2 gives each channel a real signal to meter.
  import { MIXER_CHANNELS } from '../mock-data';
  import ChannelStrip from './ChannelStrip.svelte';
  import { engineStore } from '../audio/engine-store.svelte';

  const LIVE_CHANNEL_ID = 'ch-1';

  // RMS telemetry is linear amplitude per channel (0..~1); scale up for a
  // meter that reads meaningfully at typical -12dB-ish test-tone gains
  // rather than pinned near 0. Silent (not playing, or engine not started)
  // reads a flat 0, same as an unplugged mock channel.
  const liveLevelPercent = $derived(
    engineStore.playing ? Math.min(100, Math.max(...engineStore.telemetry.rms) * 140) : 0,
  );
</script>

<footer class="mixer" aria-label="Mixer Panel">
  <h2>Mixer</h2>
  <div class="strips">
    {#each MIXER_CHANNELS as channel (channel.id)}
      <ChannelStrip
        {channel}
        liveLevel={channel.id === LIVE_CHANNEL_ID ? liveLevelPercent : null}
      />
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

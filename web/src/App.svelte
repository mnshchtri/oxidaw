<script lang="ts">
  // M0 shell + M1 "hello audio" panel. Real track/mixer state lands starting
  // M2 — see docs/MILESTONES.md. Uses Svelte 5 runes per docs/adr/0003.
  import { currentIsolationStatus } from './lib/cross-origin-isolation';
  import AudioPanel from './lib/audio/AudioPanel.svelte';

  let appName = $state('Oxidaw');

  // Read once: cross-origin isolation is fixed for the lifetime of a document,
  // so there is nothing to react to. See src/lib/cross-origin-isolation.ts.
  const isolation = currentIsolationStatus();
</script>

<div class="app-shell">
  <header class="transport-bar">
    <strong>{appName}</strong>
    <span class="placeholder">transport controls — M1/M2</span>
  </header>

  <!--
    The `crossOriginIsolated === …` label must print the *raw* browser flag,
    never the combined verdict: in the flag-true/SharedArrayBuffer-missing case
    the two disagree, and that is precisely the case this banner exists for.
    Colour and `data-isolated` follow the combined verdict, which is what
    decides whether the transport works.
  -->
  <p
    class="isolation-status"
    class:ok={isolation.usable}
    class:degraded={!isolation.usable}
    data-testid="isolation-status"
    data-isolated={String(isolation.usable)}
    data-cross-origin-isolated={String(isolation.crossOriginIsolated)}
  >
    <span aria-hidden="true">{isolation.usable ? '●' : '▲'}</span>
    <span
      >crossOriginIsolated === {String(isolation.crossOriginIsolated)} — {isolation.message}</span
    >
  </p>

  <AudioPanel />

  <div class="main-area">
    <aside class="track-list placeholder">track list — M2</aside>
    <section class="timeline placeholder">timeline / waveforms — M2 (view), M4 (editing)</section>
    <aside class="browser-panel placeholder">sample &amp; preset browser — M3</aside>
  </div>

  <footer class="bottom-panel placeholder">mixer / effects rack / editor — M2, M3</footer>
</div>

<style>
  :global(body) {
    margin: 0;
    background: #1a1a1e;
    color: #e6e6e6;
    font-family:
      system-ui,
      -apple-system,
      sans-serif;
  }

  .app-shell {
    display: grid;
    grid-template-rows: auto auto auto 1fr auto;
    height: 100vh;
  }

  .isolation-status {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    margin: 0;
    padding: 0.4rem 1rem;
    font-size: 0.8rem;
    border-bottom: 1px solid #333338;
  }

  .isolation-status.ok {
    background: #16241a;
    color: #8fd6a0;
  }

  .isolation-status.degraded {
    background: #2a2118;
    color: #e0b070;
  }

  .transport-bar {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 0.5rem 1rem;
    background: #242428;
    border-bottom: 1px solid #333338;
  }

  .main-area {
    display: grid;
    grid-template-columns: 220px 1fr 240px;
    min-height: 0;
  }

  .bottom-panel {
    height: 220px;
    border-top: 1px solid #333338;
  }

  .placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    color: #6a6a72;
    font-size: 0.85rem;
    text-align: center;
    padding: 0.5rem;
  }

  .track-list {
    border-right: 1px solid #333338;
  }

  .browser-panel {
    border-left: 1px solid #333338;
  }
</style>

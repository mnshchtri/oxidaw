<script lang="ts">
  // M0 skeleton: static layout shell only, no audio engine wired up yet.
  // Real state (transport, tracks, mixer) lands starting M1/M2 — see
  // docs/MILESTONES.md. Uses Svelte 5 runes per docs/adr/0003.
  let appName = $state('Oxidaw');
</script>

<div class="app-shell">
  <header class="transport-bar">
    <strong>{appName}</strong>
    <span class="placeholder">transport controls — M1/M2</span>
  </header>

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
    grid-template-rows: auto 1fr auto;
    height: 100vh;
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

<script lang="ts">
  // Visual UI shell (M0-scoped): static layout + mock data only, no audio
  // engine wired up yet. Real state (transport, tracks, mixer) lands starting
  // M1/M2 — see docs/MILESTONES.md. Uses Svelte 5 runes per docs/adr/0003.
  // The DAW layout itself lives in lib/daw/DawShell.svelte + lib/mock-data.ts.
  import { currentIsolationStatus } from './lib/cross-origin-isolation';
  import DawShell from './lib/daw/DawShell.svelte';

  // Read once: cross-origin isolation is fixed for the lifetime of a document,
  // so there is nothing to react to. See src/lib/cross-origin-isolation.ts.
  const isolation = currentIsolationStatus();
</script>

<div class="app-root">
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

  <DawShell />
</div>

<style>
  :global(body) {
    margin: 0;
    background: #0d0f14;
    color: #e7e9ee;
    font-family:
      system-ui,
      -apple-system,
      sans-serif;
  }

  .app-root {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }

  .isolation-status {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    margin: 0;
    padding: 0.35rem 1rem;
    font-size: 0.75rem;
    border-bottom: 1px solid #262a35;
    flex: 0 0 auto;
  }

  .isolation-status.ok {
    background: #122018;
    color: #8fd6a0;
  }

  .isolation-status.degraded {
    background: #241c14;
    color: #e0b070;
  }

  .app-root :global(.daw-shell) {
    flex: 1;
    min-height: 0;
  }
</style>

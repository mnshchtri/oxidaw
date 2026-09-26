<script lang="ts">
  // The cross-origin isolation verdict (ADR-0002, ARCHITECTURE §11): green
  // when the SharedArrayBuffer transport is available, amber when the app
  // runs in the degraded MessagePort mode. The app shows it above every
  // page only when degraded; the Engine drawer always shows it.
  //
  // The `crossOriginIsolated === …` label must print the *raw* browser flag,
  // never the combined verdict: in the flag-true/SharedArrayBuffer-missing
  // case the two disagree, and that is precisely the case this exists for.
  // Colour and `data-isolated` follow the combined verdict, which is what
  // decides whether the transport works.
  import type { IsolationStatus } from '../cross-origin-isolation';

  let { isolation }: { isolation: IsolationStatus } = $props();
</script>

<p
  class="isolation-status"
  class:ok={isolation.usable}
  class:degraded={!isolation.usable}
  data-testid="isolation-status"
  data-isolated={String(isolation.usable)}
  data-cross-origin-isolated={String(isolation.crossOriginIsolated)}
>
  <span aria-hidden="true">{isolation.usable ? '●' : '▲'}</span>
  <span>crossOriginIsolated === {String(isolation.crossOriginIsolated)} — {isolation.message}</span>
</p>

<style>
  .isolation-status {
    display: flex;
    align-items: baseline;
    gap: 0.5rem;
    margin: 0;
    padding: 0.35rem 1rem;
    font-size: 0.75rem;
    border-bottom: 1px solid var(--dw-border);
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
</style>

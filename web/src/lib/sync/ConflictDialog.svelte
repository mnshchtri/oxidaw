<script lang="ts">
  // Shown when this browser's copy and the account's have both changed
  // since they last matched (ADR-0017 §3). Neither choice loses work for
  // good: keeping this copy snapshots the account's into the project's
  // history first.
  import { sync } from './sync.svelte';

  let busy = $state(false);
  let error = $state<string | null>(null);

  async function choose(action: () => Promise<void>): Promise<void> {
    busy = true;
    error = null;
    try {
      await action();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }
</script>

<div
  class="notice conflict"
  role="alertdialog"
  aria-labelledby="conflict-title"
  data-testid="conflict-dialog"
>
  <p id="conflict-title">
    This project was changed in another browser since this copy was last synced. Which version do
    you want?
  </p>
  <div class="actions">
    <button
      type="button"
      disabled={busy}
      onclick={() => choose(() => sync.keepMine())}
      data-testid="conflict-keep-mine">Keep this version</button
    >
    <button
      type="button"
      disabled={busy}
      onclick={() => choose(() => sync.useTheirs())}
      data-testid="conflict-use-theirs">Use the other version</button
    >
  </div>
  <p class="hint">The version you don't pick stays in the project's history in your account.</p>
  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}
</div>

<style>
  .conflict {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    margin: 0;
    padding: 0.6rem 0.9rem;
    background: var(--dw-panel-alt);
    border-bottom: 1px solid var(--dw-accent);
    font-size: 0.8rem;
  }

  p {
    margin: 0;
  }

  .actions {
    display: flex;
    gap: 0.5rem;
  }

  .hint {
    color: var(--dw-text-dim);
  }

  .error {
    color: var(--dw-danger);
  }
</style>

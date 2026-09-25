<script lang="ts">
  // "Add track" button with a popover listing the track kinds. The same
  // kind list is shown inline in the empty-session state (SessionView).
  import Icon from '../ui/Icon.svelte';
  import { TRACK_KINDS, type TrackKind } from '../project/model';
  import { TRACK_KIND_ICONS } from './track-kind-icons';

  let { onAdd }: { onAdd: (kind: TrackKind) => void } = $props();

  let open = $state(false);
  const kinds = Object.keys(TRACK_KINDS) as TrackKind[];

  function choose(kind: TrackKind): void {
    open = false;
    onAdd(kind);
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (open && e.key === 'Escape') open = false;
  }}
/>

<div class="add-track">
  <button
    type="button"
    onclick={() => (open = !open)}
    aria-expanded={open}
    aria-haspopup="menu"
    data-testid="add-track-button"
  >
    <Icon name="plus" size={14} /> Add track
  </button>
  {#if open}
    <!-- Clicking outside closes the menu; the backdrop catches that click. -->
    <button type="button" class="backdrop" aria-label="Close menu" onclick={() => (open = false)}
    ></button>
    <div class="menu" role="menu">
      {#each kinds as kind (kind)}
        <button
          type="button"
          role="menuitem"
          onclick={() => choose(kind)}
          data-testid={`add-track-${kind}`}
        >
          <Icon name={TRACK_KIND_ICONS[kind]} size={18} />
          <span>
            <strong>{TRACK_KINDS[kind].label}</strong>
            <small>{TRACK_KINDS[kind].description}</small>
          </span>
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  .add-track {
    position: relative;
  }

  .add-track > button:first-child {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.8rem;
  }

  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 20;
    background: transparent;
    border: none;
    cursor: default;
  }

  .menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    z-index: 21;
    width: 18rem;
    display: flex;
    flex-direction: column;
    padding: 0.3rem;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border-strong);
    border-radius: 6px;
    box-shadow: 0 8px 24px rgb(0 0 0 / 0.45);
  }

  .menu button {
    display: flex;
    align-items: flex-start;
    gap: 0.65rem;
    padding: 0.5rem;
    text-align: left;
    background: transparent;
    border-color: transparent;
  }

  .menu button:hover {
    background: var(--dw-panel);
  }

  .menu span {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  strong {
    font-size: 0.82rem;
  }

  small {
    font-size: 0.72rem;
    color: var(--dw-text-dim);
  }
</style>

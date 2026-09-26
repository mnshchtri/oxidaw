<script lang="ts" module>
  // In the module script so callers can import the type.
  export interface MenuItem {
    label: string;
    /** Shown on the right, e.g. "S". */
    shortcut?: string;
    disabled?: boolean;
    danger?: boolean;
    run: () => void;
  }
</script>

<script lang="ts">
  // A right-click menu at a point on the page (WAI-ARIA menu pattern):
  // focus starts on the first enabled item, Up/Down/Home/End move it,
  // Enter or a click runs an item and closes the menu, and Escape, Tab or a
  // press outside close it.
  import { onMount } from 'svelte';

  let {
    x,
    y,
    items,
    onclose,
    label,
  }: { x: number; y: number; items: MenuItem[]; onclose: () => void; label: string } = $props();

  let menu = $state<HTMLDivElement>();
  // Kept inside the window: flipped left or up when it would overflow.
  let left = $state(0);
  let top = $state(0);

  function buttons(): HTMLButtonElement[] {
    return [...(menu?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  }

  onMount(() => {
    const rect = menu!.getBoundingClientRect();
    left = x + rect.width > innerWidth ? Math.max(0, x - rect.width) : x;
    top = y + rect.height > innerHeight ? Math.max(0, y - rect.height) : y;
    buttons()[0]?.focus();
    const outside = (event: PointerEvent) => {
      if (!menu?.contains(event.target as Node)) onclose();
    };
    // Capture: a press elsewhere closes the menu before it does anything else.
    addEventListener('pointerdown', outside, true);
    addEventListener('blur', onclose);
    return () => {
      removeEventListener('pointerdown', outside, true);
      removeEventListener('blur', onclose);
    };
  });

  function onkeydown(event: KeyboardEvent): void {
    // The session's shortcuts (Delete, S, …) must not act on the clip too.
    event.stopPropagation();
    const all = buttons();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (i: number) => all[(i + all.length) % all.length]?.focus();
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focus(at + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focus(at - 1);
        break;
      case 'Home':
        event.preventDefault();
        focus(0);
        break;
      case 'End':
        event.preventDefault();
        focus(all.length - 1);
        break;
      case 'Escape':
      case 'Tab':
        event.preventDefault();
        onclose();
        break;
    }
  }
</script>

<div
  bind:this={menu}
  class="menu"
  role="menu"
  aria-label={label}
  tabindex="-1"
  style:left="{left}px"
  style:top="{top}px"
  {onkeydown}
  oncontextmenu={(e) => e.preventDefault()}
  data-testid="context-menu"
>
  {#each items as item (item.label)}
    <button
      type="button"
      role="menuitem"
      class:danger={item.danger}
      disabled={item.disabled}
      onclick={() => {
        onclose();
        item.run();
      }}
    >
      <span>{item.label}</span>
      {#if item.shortcut}<kbd>{item.shortcut}</kbd>{/if}
    </button>
  {/each}
</div>

<style>
  .menu {
    position: fixed;
    z-index: 100;
    display: flex;
    flex-direction: column;
    min-width: 12rem;
    padding: 0.25rem;
    background: var(--dw-panel);
    border: 1px solid var(--dw-border-strong);
    border-radius: 6px;
    box-shadow: 0 6px 20px rgb(0 0 0 / 45%);
    font-size: 0.8rem;
  }

  button {
    display: flex;
    justify-content: space-between;
    gap: 1.5rem;
    padding: 0.3rem 0.6rem;
    border: 0;
    border-radius: 4px;
    background: transparent;
    text-align: left;
  }

  button:hover:not(:disabled),
  button:focus-visible {
    background: var(--dw-panel-alt);
    outline: none;
  }

  button:disabled {
    opacity: 0.4;
  }

  button.danger {
    color: var(--dw-danger);
  }

  kbd {
    font-family: var(--dw-mono);
    font-size: 0.7rem;
    color: var(--dw-text-dim);
  }
</style>

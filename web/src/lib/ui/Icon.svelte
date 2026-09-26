<script lang="ts" module>
  // Small hand-rolled line-icon set (24×24 grid, stroke-based), so the app
  // needs no icon font or library dependency. The type lives in the module
  // script so other files can import it.
  export type IconName =
    | 'logo-mark'
    | 'play'
    | 'pause'
    | 'to-start'
    | 'import'
    | 'undo'
    | 'redo'
    | 'plus'
    | 'trash'
    | 'back'
    | 'chevron'
    | 'mic'
    | 'piano'
    | 'drum'
    | 'engine'
    | 'sliders';
</script>

<script lang="ts">
  let { name, size = 18 }: { name: IconName; size?: number } = $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  focusable="false"
  class="icon"
>
  {#if name === 'logo-mark'}
    <rect x="1" y="9" width="3" height="6" rx="1" fill="currentColor" stroke="none" />
    <rect x="6" y="5" width="3" height="14" rx="1" fill="currentColor" stroke="none" />
    <rect x="11" y="2" width="3" height="20" rx="1" fill="currentColor" stroke="none" />
    <rect x="16" y="7" width="3" height="10" rx="1" fill="currentColor" stroke="none" />
    <rect x="21" y="10" width="2" height="4" rx="1" fill="currentColor" stroke="none" />
  {:else if name === 'play'}
    <polygon points="6 3 20 12 6 21" fill="currentColor" stroke="none" />
  {:else if name === 'pause'}
    <rect x="5" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
    <rect x="15" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
  {:else if name === 'to-start'}
    <line x1="5" y1="4" x2="5" y2="20" />
    <polygon points="19 4 8 12 19 20" fill="currentColor" stroke="none" />
  {:else if name === 'import'}
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  {:else if name === 'undo'}
    <polyline points="9 14 4 9 9 4" />
    <path d="M4 9h11a5 5 0 0 1 0 10h-4" />
  {:else if name === 'redo'}
    <polyline points="15 14 20 9 15 4" />
    <path d="M20 9H9a5 5 0 0 0 0 10h4" />
  {:else if name === 'plus'}
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  {:else if name === 'trash'}
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
  {:else if name === 'back'}
    <polyline points="15 18 9 12 15 6" />
  {:else if name === 'chevron'}
    <polyline points="9 6 15 12 9 18" />
  {:else if name === 'mic'}
    <rect x="9" y="2" width="6" height="12" rx="3" />
    <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
    <line x1="12" y1="18" x2="12" y2="22" />
  {:else if name === 'piano'}
    <rect x="2" y="4" width="20" height="16" rx="2" />
    <line x1="8" y1="4" x2="8" y2="20" />
    <line x1="16" y1="4" x2="16" y2="20" />
    <rect x="6" y="4" width="4" height="9" fill="currentColor" stroke="none" />
    <rect x="14" y="4" width="4" height="9" fill="currentColor" stroke="none" />
  {:else if name === 'drum'}
    <ellipse cx="12" cy="8" rx="9" ry="3.5" />
    <path d="M3 8v8c0 1.9 4 3.5 9 3.5s9-1.6 9-3.5V8" />
    <line x1="7" y1="2" x2="11" y2="7" />
    <line x1="17" y1="2" x2="13" y2="7" />
  {:else if name === 'engine'}
    <polyline points="2 12 6 12 9 4 15 20 18 12 22 12" />
  {:else if name === 'sliders'}
    <line x1="6" y1="3" x2="6" y2="21" />
    <line x1="12" y1="3" x2="12" y2="21" />
    <line x1="18" y1="3" x2="18" y2="21" />
    <rect x="3" y="13" width="6" height="3" rx="1" fill="currentColor" />
    <rect x="9" y="6" width="6" height="3" rx="1" fill="currentColor" />
    <rect x="15" y="15" width="6" height="3" rx="1" fill="currentColor" />
  {/if}
</svg>

<style>
  /* Icons sit in flex rows next to text; never let them be squeezed. */
  .icon {
    flex-shrink: 0;
  }
</style>

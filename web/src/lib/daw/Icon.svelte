<script lang="ts">
  // Small hand-rolled line-icon set so the DAW shell doesn't need an icon
  // font/library dependency for what is currently a static visual mock.
  export type IconName =
    | 'logo-mark'
    | 'play'
    | 'stop'
    | 'record'
    | 'loop'
    | 'skip-back'
    | 'rewind'
    | 'grid'
    | 'camera'
    | 'settings'
    | 'search'
    | 'folder'
    | 'chevron-right'
    | 'file-audio'
    | 'download'
    | 'expand';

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
>
  {#if name === 'logo-mark'}
    <rect x="1" y="9" width="3" height="6" rx="1" fill="currentColor" stroke="none" />
    <rect x="6" y="5" width="3" height="14" rx="1" fill="currentColor" stroke="none" />
    <rect x="11" y="2" width="3" height="20" rx="1" fill="currentColor" stroke="none" />
    <rect x="16" y="7" width="3" height="10" rx="1" fill="currentColor" stroke="none" />
    <rect x="21" y="10" width="2" height="4" rx="1" fill="currentColor" stroke="none" />
  {:else if name === 'play'}
    <polygon points="6 3 20 12 6 21" fill="currentColor" stroke="none" />
  {:else if name === 'stop'}
    <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" stroke="none" />
  {:else if name === 'record'}
    <circle cx="12" cy="12" r="8" fill="currentColor" stroke="none" />
  {:else if name === 'loop'}
    <path d="M17 2l4 4-4 4" />
    <path d="M3 11V9a4 4 0 0 1 4-4h14" />
    <path d="M7 22l-4-4 4-4" />
    <path d="M21 13v2a4 4 0 0 1-4 4H3" />
  {:else if name === 'skip-back'}
    <polygon points="19 20 9 12 19 4 19 20" fill="currentColor" stroke="none" />
    <line x1="5" y1="19" x2="5" y2="5" />
  {:else if name === 'rewind'}
    <polygon points="11 19 2 12 11 5 11 19" fill="currentColor" stroke="none" />
    <polygon points="22 19 13 12 22 5 22 19" fill="currentColor" stroke="none" />
  {:else if name === 'grid'}
    <rect x="3" y="3" width="7" height="7" rx="1" />
    <rect x="14" y="3" width="7" height="7" rx="1" />
    <rect x="14" y="14" width="7" height="7" rx="1" />
    <rect x="3" y="14" width="7" height="7" rx="1" />
  {:else if name === 'camera'}
    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
    <circle cx="12" cy="13" r="4" />
  {:else if name === 'settings'}
    <circle cx="12" cy="12" r="3" />
    <path
      d="M12 2v4m0 12v4m10-10h-4M6 12H2m15.5-6.5l-2.8 2.8M9.3 15.7l-2.8 2.8m0-13l2.8 2.8m6.4 6.4l2.8 2.8"
    />
  {:else if name === 'search'}
    <circle cx="11" cy="11" r="7" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
  {:else if name === 'folder'}
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  {:else if name === 'chevron-right'}
    <polyline points="9 18 15 12 9 6" />
  {:else if name === 'file-audio'}
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
    <path d="M8 15.5c.7-1.8 1.3-1.8 2 0s1.3 1.8 2 0 1.3-1.8 2 0" />
  {:else if name === 'download'}
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  {:else if name === 'expand'}
    <polyline points="15 3 21 3 21 9" />
    <polyline points="9 21 3 21 3 15" />
    <line x1="21" y1="3" x2="14" y2="10" />
    <line x1="3" y1="21" x2="10" y2="14" />
  {/if}
</svg>

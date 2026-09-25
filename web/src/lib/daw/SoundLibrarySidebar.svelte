<script lang="ts">
  import { SOUND_LIBRARY } from '../mock-data';
  import Icon from './Icon.svelte';
  import FileTreeNode from './FileTreeNode.svelte';

  let query = $state('');
</script>

<aside class="library" aria-label="Sound Library">
  <h2>Sound Library</h2>

  <div class="search">
    <Icon name="search" size={14} />
    <input
      type="search"
      class="search-input"
      placeholder="Search samples, presets…"
      aria-label="Search sound library"
      bind:value={query}
    />
  </div>

  <div class="tree" role="tree">
    {#each SOUND_LIBRARY as node (node.id)}
      <FileTreeNode {node} depth={0} filter={query} />
    {/each}
  </div>
</aside>

<style>
  .library {
    display: flex;
    flex-direction: column;
    min-height: 0;
    padding: 0.75rem;
    background: var(--dw-panel);
    border-right: 1px solid var(--dw-border);
    overflow: hidden;
  }

  h2 {
    margin: 0 0 0.6rem;
    font-size: 0.72rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--dw-text-dim);
    font-weight: 600;
  }

  .search {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.5rem;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-radius: 6px;
    color: var(--dw-text-dim);
    margin-bottom: 0.6rem;
  }

  .search-input {
    flex: 1;
    min-width: 0;
    background: transparent;
    border: none;
    color: var(--dw-text);
    font-size: 0.8rem;
  }

  .search-input:focus {
    outline: none;
  }

  .search-input::placeholder {
    color: var(--dw-text-dim);
  }

  .tree {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
  }
</style>

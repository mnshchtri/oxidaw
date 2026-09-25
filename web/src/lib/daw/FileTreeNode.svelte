<script lang="ts">
  // Recursive file-tree row. Svelte components may import themselves for
  // recursive rendering, which is what makes this reusable for the
  // "Sample > Effects" nested-folder case in the reference design.
  import type { FileTreeNode as TreeNode } from '../mock-data';
  import Icon from './Icon.svelte';
  import FileTreeNode from './FileTreeNode.svelte';

  let { node, depth, filter = '' }: { node: TreeNode; depth: number; filter?: string } = $props();

  let expanded = $state(true);

  function matches(n: TreeNode, query: string): boolean {
    if (!query) return true;
    const q = query.toLowerCase();
    if (n.name.toLowerCase().includes(q)) return true;
    return (n.children ?? []).some((child) => matches(child, q));
  }

  const visible = $derived(matches(node, filter));
</script>

{#if visible}
  {#if node.kind === 'folder'}
    <div class="node" style={`--depth:${depth}`}>
      <button
        type="button"
        class="row folder-row"
        aria-expanded={expanded}
        onclick={() => (expanded = !expanded)}
      >
        <span class="chevron" class:open={expanded}><Icon name="chevron-right" size={12} /></span>
        <span class="row-icon folder"><Icon name="folder" size={14} /></span>
        <span class="label">{node.name}</span>
      </button>
      {#if expanded}
        <div class="children" role="group">
          {#each node.children ?? [] as child (child.id)}
            <FileTreeNode node={child} depth={depth + 1} {filter} />
          {/each}
        </div>
      {/if}
    </div>
  {:else}
    <button type="button" class="row file-row" style={`--depth:${depth}`}>
      <span class="row-icon file"><Icon name="file-audio" size={13} /></span>
      <span class="label">{node.name}</span>
    </button>
  {/if}
{/if}

<style>
  .node {
    display: contents;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    width: 100%;
    padding: 0.2rem 0.4rem;
    padding-left: calc(0.5rem + var(--depth, 0) * 0.9rem);
    background: transparent;
    border: none;
    color: var(--dw-text-dim);
    font-size: 0.78rem;
    text-align: left;
    cursor: pointer;
    border-radius: 4px;
  }

  .row:hover {
    background: var(--dw-panel-alt);
    color: var(--dw-text);
  }

  .row:focus-visible {
    outline: 2px solid var(--dw-accent-vocals);
    outline-offset: -2px;
  }

  .chevron {
    display: inline-flex;
    transition: transform 0.12s ease;
    color: var(--dw-text-dim);
  }

  .chevron.open {
    transform: rotate(90deg);
  }

  .row-icon.folder {
    color: var(--dw-accent-vocals);
  }

  .row-icon.file {
    color: #7fa3d6;
  }

  .label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .file-row {
    padding-left: calc(1.4rem + var(--depth, 0) * 0.9rem);
  }
</style>

<script lang="ts">
  // A text field that commits on Enter/blur (`change`), not on every
  // keystroke, so a rename is one undo step. An invalid name (empty, too
  // long) snaps back to the current value instead of being committed;
  // Escape cancels the edit.
  import { validateName } from '../project/model';

  let {
    value,
    label,
    onCommit,
    testid,
  }: { value: string; label: string; onCommit: (name: string) => void; testid?: string } = $props();

  function commit(input: HTMLInputElement): void {
    const name = input.value.trim();
    if (name !== value && validateName(label, name) === null) onCommit(name);
    else input.value = value;
  }
</script>

<input
  type="text"
  class="name-input"
  {value}
  maxlength="100"
  aria-label={label}
  data-testid={testid}
  onchange={(e) => commit(e.currentTarget)}
  onkeydown={(e) => {
    if (e.key === 'Escape') {
      e.currentTarget.value = value;
      e.currentTarget.blur();
    }
  }}
/>

<style>
  .name-input {
    min-width: 0;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 4px;
    padding: 0.2rem 0.4rem;
    text-overflow: ellipsis;
  }

  .name-input:hover {
    border-color: var(--dw-border);
  }

  .name-input:focus {
    background: var(--dw-bg);
    border-color: var(--dw-accent);
    outline: none;
  }
</style>

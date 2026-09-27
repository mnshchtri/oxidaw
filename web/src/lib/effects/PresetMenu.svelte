<script lang="ts">
  // The rack's chain presets (ADR-0011 §7): apply a factory or user
  // preset (it replaces the chain, one undo step), save the chain as a
  // user preset, and rename or delete user presets. Signed in, presets
  // only this browser has are listed apart and can be moved to the account
  // (ADR-0017 §5). A popover rather than a `role="menu"`, because it holds
  // text fields.
  import { applyChainPreset } from '../session/actions';
  import { validateName } from '../project/model';
  import type { EffectInstance } from './catalog';
  import { describePreset, FACTORY_PRESETS, presetFromChain, type Preset } from './presets';
  import { userPresets } from './user-presets.svelte';

  let { trackId, chain }: { trackId: string | null; chain: readonly EffectInstance[] } = $props();

  // Signed in, *Yours* is the account's.
  const sections = $derived([
    { title: 'Yours', presets: userPresets.list, local: false },
    ...(userPresets.browser.length
      ? [{ title: 'This browser', presets: userPresets.browser, local: true }]
      : []),
  ]);

  let open = $state(false);
  let name = $state('');
  let renaming = $state<string | null>(null);
  let newName = $state('');

  const nameProblem = $derived(validateName('Preset name', name));
  const renameProblem = $derived(validateName('Preset name', newName));

  function toggle(): void {
    open = !open;
    if (open) void userPresets.load();
  }

  function apply(preset: Preset): void {
    open = false;
    applyChainPreset(trackId, preset);
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (nameProblem || chain.length === 0) return;
    await userPresets.save(presetFromChain(name, chain));
    name = '';
  }

  async function rename(event: SubmitEvent, id: string): Promise<void> {
    event.preventDefault();
    if (renameProblem) return;
    await userPresets.rename(id, newName);
    renaming = null;
  }
</script>

<div class="presets">
  <button
    type="button"
    aria-expanded={open}
    aria-controls="preset-popover"
    onclick={toggle}
    data-testid="preset-menu-button">Presets</button
  >
  {#if open}
    <div
      id="preset-popover"
      class="popover"
      role="group"
      aria-label="Chain presets"
      data-testid="preset-popover"
    >
      <h3>Factory</h3>
      <ul>
        {#each FACTORY_PRESETS as preset (preset.name)}
          <li>
            <button
              type="button"
              class="apply"
              title={describePreset(preset)}
              onclick={() => apply(preset)}
              data-testid="apply-preset">{preset.name}</button
            >
          </li>
        {/each}
      </ul>
      {#each sections as section (section.local)}
        <h3>{section.title}</h3>
        {#if section.presets.length === 0}
          <p class="dim">None saved yet.</p>
        {/if}
        <ul>
          {#each section.presets as preset (preset.id)}
            <li data-testid={section.local ? 'browser-preset' : 'user-preset'}>
              {#if renaming === preset.id}
                <form class="row" onsubmit={(e) => rename(e, preset.id)}>
                  <input
                    aria-label={`New name for ${preset.name}`}
                    bind:value={newName}
                    data-testid="rename-preset-input"
                  />
                  <button type="submit" disabled={renameProblem !== null}>OK</button>
                  <button type="button" onclick={() => (renaming = null)}>Cancel</button>
                </form>
              {:else}
                <div class="row">
                  <button
                    type="button"
                    class="apply"
                    title={describePreset(preset)}
                    onclick={() => apply(preset)}
                    data-testid="apply-preset">{preset.name}</button
                  >
                  <button
                    type="button"
                    class="small"
                    aria-label={`Rename ${preset.name}`}
                    onclick={() => {
                      renaming = preset.id;
                      newName = preset.name;
                    }}
                    data-testid="rename-preset-button">Rename</button
                  >
                  {#if section.local}
                    <button
                      type="button"
                      class="small"
                      aria-label={`Move ${preset.name} to your account`}
                      onclick={() => void userPresets.moveToAccount(preset.id)}
                      data-testid="move-preset-button">Move</button
                    >
                  {/if}
                  <button
                    type="button"
                    class="small"
                    aria-label={`Delete ${preset.name}`}
                    onclick={() => void userPresets.remove(preset.id)}
                    data-testid="delete-preset-button">Delete</button
                  >
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/each}
      <form class="row save" onsubmit={save}>
        <input
          aria-label="Name for this chain as a preset"
          placeholder="Save this chain as…"
          bind:value={name}
          disabled={chain.length === 0}
          data-testid="preset-name-input"
        />
        <button
          type="submit"
          disabled={chain.length === 0 || nameProblem !== null}
          data-testid="save-preset-button">Save</button
        >
      </form>
      {#if userPresets.error}
        <p class="error" role="alert">{userPresets.error}</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .presets {
    position: relative;
  }

  .presets > button {
    font-size: 0.75rem;
  }

  .popover {
    position: absolute;
    right: 0;
    z-index: 10;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    width: 17rem;
    margin-top: 0.2rem;
    padding: 0.4rem;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-radius: 4px;
  }

  h3 {
    margin: 0.2rem 0 0;
    font-size: 0.7rem;
    color: var(--dw-text-dim);
    text-transform: uppercase;
  }

  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .row {
    display: flex;
    gap: 0.25rem;
    align-items: center;
  }

  .row input {
    flex: 1;
    min-width: 0;
    font-size: 0.75rem;
  }

  .apply {
    flex: 1;
    width: 100%;
    text-align: left;
    background: transparent;
    border-color: transparent;
    font-size: 0.78rem;
  }

  .apply:hover {
    background: var(--dw-panel);
  }

  .small,
  .row button {
    font-size: 0.7rem;
  }

  .save {
    padding-top: 0.3rem;
    border-top: 1px solid var(--dw-border);
  }

  .dim {
    margin: 0;
    font-size: 0.75rem;
    color: var(--dw-text-dim);
  }

  .error {
    margin: 0;
    font-size: 0.75rem;
    color: var(--dw-danger);
  }
</style>

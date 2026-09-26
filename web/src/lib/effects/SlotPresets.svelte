<script lang="ts">
  // One slot's presets (ADR-0011 §7): every single-effect preset of this
  // effect's type, factory and user, loads into the slot (one undo step);
  // the slot's own settings can be saved as a new one.
  import { applySlotPreset } from '../session/actions';
  import { validateName } from '../project/model';
  import type { EffectInstance } from './catalog';
  import { FACTORY_PRESETS, isSlotPreset, presetFromChain } from './presets';
  import { userPresets } from './user-presets.svelte';

  let { instance, name }: { instance: EffectInstance; name: string } = $props();

  const presets = $derived(
    [...FACTORY_PRESETS, ...userPresets.list].filter((p) => isSlotPreset(p, instance.type)),
  );
  let saving = $state(false);
  let presetName = $state('');
  const problem = $derived(validateName('Preset name', presetName));

  $effect(() => {
    void userPresets.load();
  });

  function onSelect(event: Event): void {
    const select = event.currentTarget as HTMLSelectElement;
    const preset = presets[Number(select.value)];
    select.value = '';
    if (preset) applySlotPreset(instance.id, preset);
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (problem) return;
    await userPresets.save(presetFromChain(presetName, [instance]));
    presetName = '';
    saving = false;
  }
</script>

<div class="slot-presets">
  <select aria-label={`${name} preset`} onchange={onSelect} data-testid="slot-preset-select">
    <option value="">{presets.length ? 'Load preset…' : 'No presets'}</option>
    {#each presets as preset, i (i)}
      <option value={i}>{preset.name}</option>
    {/each}
  </select>
  {#if saving}
    <form onsubmit={save}>
      <input
        aria-label={`Name for this ${name} preset`}
        bind:value={presetName}
        data-testid="slot-preset-name-input"
      />
      <button type="submit" disabled={problem !== null} data-testid="slot-preset-save">Save</button>
      <button type="button" onclick={() => (saving = false)}>Cancel</button>
    </form>
  {:else}
    <button type="button" onclick={() => (saving = true)} data-testid="slot-preset-save-as"
      >Save as preset…</button
    >
  {/if}
</div>

<style>
  .slot-presets,
  form {
    display: flex;
    gap: 0.3rem;
    align-items: center;
    font-size: 0.75rem;
  }

  .slot-presets {
    padding-bottom: 0.3rem;
  }

  select,
  input,
  button {
    font-size: 0.72rem;
  }

  input {
    min-width: 0;
    width: 9rem;
  }
</style>

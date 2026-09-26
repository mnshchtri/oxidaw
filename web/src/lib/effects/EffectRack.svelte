<script lang="ts">
  // The effect rack (ADR-0011 §6): one chain, top to bottom in processing
  // order. Each slot has bypass, expand, Move up/down and remove; the
  // expanded slot shows its generated panel. Slots reorder by drag and
  // drop, by the Move buttons, or with Alt+↑/↓ on a slot's name button —
  // drag and drop alone isn't accessible. Presets: the header's menu for
  // the chain, each panel's row for its slot.
  import { tick } from 'svelte';
  import type { Project } from '../project/model';
  import {
    addEffectOfType,
    deleteEffect,
    moveEffectTo,
    toggleEffect,
    updateEffectParam,
  } from '../session/actions';
  import Icon from '../ui/Icon.svelte';
  import { EFFECT_TYPES, effectType, MAX_CHAIN_EFFECTS } from './catalog';
  import ParamControl from './ParamControl.svelte';
  import PresetMenu from './PresetMenu.svelte';
  import SlotPresets from './SlotPresets.svelte';
  import { rack } from './rack.svelte';

  let { project }: { project: Project } = $props();

  const trackId = $derived(rack.trackId);
  const track = $derived(
    trackId === null ? null : (project.tracks.find((t) => t.id === trackId) ?? null),
  );
  // A track deleted (or undone away) while its rack is open shows nothing.
  const chain = $derived(trackId === null ? project.masterEffects : (track?.effects ?? null));
  const title = $derived(trackId === null ? 'Master' : (track?.name ?? ''));

  let expanded = $state<Record<string, boolean>>({});
  let menuOpen = $state(false);
  let dragging = $state<string | null>(null);
  let dropIndex = $state<number | null>(null);
  let list = $state<HTMLOListElement>();

  async function move(id: string, to: number): Promise<void> {
    moveEffectTo(trackId, id, to);
    // Keep focus on the moved slot so Alt+↑/↓ can be repeated.
    await tick();
    list
      ?.querySelector<HTMLElement>(`[data-effect-id="${id}"] [data-testid="effect-expand-button"]`)
      ?.focus();
  }

  function onSlotKeydown(event: KeyboardEvent, id: string, index: number): void {
    if (!event.altKey) return;
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      void move(id, index - 1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      void move(id, index + 1);
    }
  }

  function onDrop(event: DragEvent, index: number): void {
    event.preventDefault();
    const id = dragging;
    dragging = null;
    dropIndex = null;
    if (!id || !chain) return;
    const from = chain.findIndex((e) => e.id === id);
    // Dropping on a slot puts the dragged one where that slot is.
    if (from >= 0) void move(id, index);
  }
</script>

{#if chain}
  <section class="rack" aria-label={`${title} effects`} data-testid="effect-rack">
    <header>
      <h2>Effects — {title}</h2>
      <PresetMenu {trackId} {chain} />
      <div class="add">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={chain.length >= MAX_CHAIN_EFFECTS}
          title={chain.length >= MAX_CHAIN_EFFECTS
            ? `A chain holds up to ${MAX_CHAIN_EFFECTS} effects`
            : undefined}
          onclick={() => (menuOpen = !menuOpen)}
          data-testid="add-effect-button"
        >
          <Icon name="plus" size={14} /> Add effect
        </button>
        {#if menuOpen}
          <ul class="menu" role="menu">
            {#each EFFECT_TYPES as type (type.id)}
              <li role="none">
                <button
                  type="button"
                  role="menuitem"
                  onclick={() => {
                    menuOpen = false;
                    addEffectOfType(trackId, type);
                  }}
                  data-testid={`add-effect-${type.id}`}>{type.name}</button
                >
              </li>
            {/each}
          </ul>
        {/if}
      </div>
      <button
        type="button"
        class="icon-button"
        aria-label="Close effects"
        onclick={() => (rack.target = null)}
        data-testid="close-rack-button">✕</button
      >
    </header>
    {#if chain.length === 0}
      <p class="empty">No effects. Add one to process this {trackId === null ? 'mix' : 'track'}.</p>
    {/if}
    <ol bind:this={list}>
      {#each chain as effect, index (effect.id)}
        {@const type = effectType(effect.type)}
        {@const name = type?.name ?? effect.type}
        <li
          class="slot"
          class:bypassed={!effect.enabled}
          class:drop-target={dropIndex === index && dragging !== effect.id}
          draggable="true"
          data-effect-id={effect.id}
          data-testid="effect-slot"
          ondragstart={(e) => {
            dragging = effect.id;
            e.dataTransfer?.setData('text/plain', effect.id);
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
          }}
          ondragend={() => {
            dragging = null;
            dropIndex = null;
          }}
          ondragover={(e) => {
            if (!dragging) return;
            e.preventDefault();
            dropIndex = index;
          }}
          ondrop={(e) => onDrop(e, index)}
        >
          <div class="slot-header">
            <span class="grip" aria-hidden="true">⠿</span>
            <button
              type="button"
              class="power"
              class:on={effect.enabled}
              aria-pressed={effect.enabled}
              aria-label={`${effect.enabled ? 'Bypass' : 'Enable'} ${name}`}
              title={effect.enabled ? 'Bypass' : 'Enable'}
              onclick={() => toggleEffect(effect.id, !effect.enabled)}
              data-testid="effect-bypass-button">⏻</button
            >
            <button
              type="button"
              class="expand"
              aria-expanded={expanded[effect.id] ?? false}
              aria-label={`${name}, position ${index + 1} of ${chain.length}${effect.enabled ? '' : ', bypassed'}`}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              title="Alt+↑/↓ to move"
              onkeydown={(e) => onSlotKeydown(e, effect.id, index)}
              onclick={() => (expanded[effect.id] = !(expanded[effect.id] ?? false))}
              data-testid="effect-expand-button"
            >
              <span class="chevron" aria-hidden="true">{expanded[effect.id] ? '▾' : '▸'}</span>
              {name}
            </button>
            <button
              type="button"
              class="icon-button"
              aria-label={`Move ${name} up`}
              disabled={index === 0}
              onclick={() => void move(effect.id, index - 1)}
              data-testid="effect-move-up">↑</button
            >
            <button
              type="button"
              class="icon-button"
              aria-label={`Move ${name} down`}
              disabled={index === chain.length - 1}
              onclick={() => void move(effect.id, index + 1)}
              data-testid="effect-move-down">↓</button
            >
            <button
              type="button"
              class="icon-button delete"
              aria-label={`Remove ${name}`}
              onclick={() => deleteEffect(effect.id)}
              data-testid="effect-remove-button"
            >
              <Icon name="trash" size={14} />
            </button>
          </div>
          {#if expanded[effect.id] && type}
            <div class="panel" data-testid="effect-panel">
              <SlotPresets instance={effect} {name} />
              {#each type.params as param (param.id)}
                <ParamControl
                  {param}
                  value={effect.params[param.id] ?? param.default}
                  label={`${name} ${param.name}`}
                  onChange={(value) => updateEffectParam(effect.id, param.id, value)}
                />
              {/each}
            </div>
          {/if}
        </li>
      {/each}
    </ol>
  </section>
{/if}

<style>
  .rack {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    max-height: 45%;
    overflow: auto;
    padding: 0.5rem 0.8rem;
    background: var(--dw-panel);
    border-top: 1px solid var(--dw-border);
  }

  header {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  h2 {
    flex: 1;
    margin: 0;
    font-size: 0.85rem;
  }

  .add {
    position: relative;
  }

  .add > button {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-size: 0.75rem;
  }

  .menu {
    position: absolute;
    right: 0;
    z-index: 10;
    min-width: 10rem;
    margin: 0.2rem 0 0;
    padding: 0.25rem;
    list-style: none;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-radius: 4px;
  }

  .menu button {
    width: 100%;
    text-align: left;
    background: transparent;
    border-color: transparent;
    font-size: 0.78rem;
  }

  .menu button:hover {
    background: var(--dw-panel);
  }

  .empty {
    margin: 0;
    font-size: 0.8rem;
    color: var(--dw-text-dim);
  }

  ol {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .slot {
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-radius: 4px;
  }

  .slot.drop-target {
    border-top: 2px solid var(--dw-accent);
  }

  .slot.bypassed .expand {
    color: var(--dw-text-dim);
  }

  .slot-header {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.2rem 0.3rem;
  }

  .grip {
    cursor: grab;
    color: var(--dw-text-dim);
  }

  .power {
    width: 1.6rem;
    padding: 0.05rem 0;
    font-size: 0.75rem;
  }

  .power.on {
    background: var(--dw-ok);
    border-color: var(--dw-ok);
    color: #000;
  }

  .expand {
    flex: 1;
    text-align: left;
    background: transparent;
    border-color: transparent;
    font-size: 0.8rem;
    font-weight: 600;
  }

  .icon-button {
    display: inline-flex;
    padding: 0.2rem 0.35rem;
    background: transparent;
    border-color: transparent;
    color: var(--dw-text-dim);
  }

  .delete:hover {
    color: var(--dw-danger);
  }

  .panel {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.4rem 0.6rem 0.6rem;
    border-top: 1px solid var(--dw-border);
  }
</style>

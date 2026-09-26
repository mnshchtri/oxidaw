<script lang="ts">
  // One generated control (ADR-0011 §6): a slider with its formatted value,
  // which can be clicked to type a value, or a <select> for a choice.
  // The slider runs over 0..1 in *position*, mapped through the
  // parameter's scale, so a frequency slider spends as much travel on each
  // octave. Double-click resets to the default.
  import { tick } from 'svelte';
  import {
    formatParam,
    paramToPosition,
    parseParam,
    positionToParam,
    type ParamType,
  } from './catalog';

  let {
    param,
    value,
    label,
    onChange,
  }: { param: ParamType; value: number; label: string; onChange: (value: number) => void } =
    $props();

  let typing = $state(false);
  let text = $state('');
  let input = $state<HTMLInputElement>();

  async function startTyping(): Promise<void> {
    text = formatParam(param, value);
    typing = true;
    await tick();
    input?.select();
  }

  function commit(): void {
    if (!typing) return;
    typing = false;
    const parsed = parseParam(param, text);
    if (parsed !== null && parsed !== value) onChange(parsed);
  }
</script>

<div class="param" data-testid="effect-param" data-param={param.id}>
  <span class="name">{param.name}</span>
  {#if param.scale === 'choice'}
    <select
      aria-label={label}
      {value}
      onchange={(e) => onChange(Number(e.currentTarget.value))}
      data-testid="effect-param-select"
    >
      {#each param.options ?? [] as option, index (index)}
        <option value={index}>{option}</option>
      {/each}
    </select>
  {:else}
    <input
      type="range"
      min="0"
      max="1"
      step="0.001"
      aria-label={label}
      aria-valuetext={formatParam(param, value)}
      value={paramToPosition(param, value)}
      oninput={(e) => onChange(positionToParam(param, Number(e.currentTarget.value)))}
      ondblclick={() => onChange(param.default)}
      data-testid="effect-param-slider"
    />
    {#if typing}
      <input
        bind:this={input}
        class="entry"
        type="text"
        aria-label={`${label} value`}
        bind:value={text}
        onblur={commit}
        onkeydown={(e) => {
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') typing = false;
        }}
        data-testid="effect-param-entry"
      />
    {:else}
      <button
        type="button"
        class="readout"
        title="Click to type a value"
        aria-label={`${label}: ${formatParam(param, value)}. Type a value`}
        onclick={startTyping}
        data-testid="effect-param-value">{formatParam(param, value)}</button
      >
    {/if}
  {/if}
</div>

<style>
  .param {
    display: grid;
    grid-template-columns: 5.5rem 1fr 5.5rem;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.75rem;
  }

  .name {
    color: var(--dw-text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  input[type='range'] {
    width: 100%;
    accent-color: var(--dw-accent);
  }

  select {
    grid-column: 2 / span 2;
    font-size: 0.75rem;
  }

  .readout,
  .entry {
    width: 100%;
    box-sizing: border-box;
    padding: 0.1rem 0.3rem;
    font-family: var(--dw-mono);
    font-size: 0.7rem;
    font-variant-numeric: tabular-nums;
    text-align: right;
  }

  .readout {
    background: transparent;
    border-color: transparent;
    color: var(--dw-text);
  }
</style>

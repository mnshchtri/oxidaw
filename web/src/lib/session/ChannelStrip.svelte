<script lang="ts">
  // One mixer channel: volume fader, pan, mute, solo, and — for audio
  // tracks, the only ones the engine plays so far — a level meter.
  import { VOLUME_RANGE_DB, type Track } from '../project/model';
  import Meter from './Meter.svelte';
  import { formatPan, formatVolume, updateTrack } from './actions';
  import { rack } from '../effects/rack.svelte';

  let { track, audible }: { track: Track; audible: boolean } = $props();
</script>

<div
  class="strip"
  class:silenced={!audible}
  style:--track-color={track.color}
  data-testid="channel-strip"
>
  <span class="name" title={track.name}>{track.name}</span>
  <button
    type="button"
    class="fx"
    class:on={rack.isShowing({ kind: 'track', trackId: track.id })}
    aria-pressed={rack.isShowing({ kind: 'track', trackId: track.id })}
    aria-label={`Effects for ${track.name}`}
    onclick={() => rack.toggle({ kind: 'track', trackId: track.id })}
    data-testid="strip-fx-button"
    >FX{track.effects.length > 0 ? ` ${track.effects.length}` : ''}</button
  >
  <label class="pan">
    <span class="value">{formatPan(track.pan)}</span>
    <input
      type="range"
      min="-1"
      max="1"
      step="0.01"
      value={track.pan}
      aria-label={`${track.name} pan`}
      oninput={(e) => updateTrack(track.id, 'pan', Number(e.currentTarget.value))}
      ondblclick={() => updateTrack(track.id, 'pan', 0)}
      data-testid="pan-slider"
    />
  </label>
  <div class="fader-row">
    <input
      type="range"
      class="fader"
      min={VOLUME_RANGE_DB[0]}
      max={VOLUME_RANGE_DB[1]}
      step="0.1"
      value={track.volumeDb}
      aria-label={`${track.name} volume`}
      oninput={(e) => updateTrack(track.id, 'volumeDb', Number(e.currentTarget.value))}
      ondblclick={() => updateTrack(track.id, 'volumeDb', 0)}
      data-testid="volume-fader"
    />
    {#if track.kind === 'audio' || track.kind === 'instrument'}
      <Meter trackId={track.id} label={`${track.name} level`} />
    {/if}
  </div>
  <span class="value" data-testid="volume-readout">{formatVolume(track.volumeDb)}</span>
  <div class="buttons">
    <button
      type="button"
      class="mute"
      class:on={track.muted}
      aria-pressed={track.muted}
      aria-label={`Mute ${track.name}`}
      onclick={() => updateTrack(track.id, 'muted', !track.muted)}>M</button
    >
    <button
      type="button"
      class="solo"
      class:on={track.soloed}
      aria-pressed={track.soloed}
      aria-label={`Solo ${track.name}`}
      onclick={() => updateTrack(track.id, 'soloed', !track.soloed)}>S</button
    >
  </div>
</div>

<style>
  .strip {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.45rem;
    width: 5.5rem;
    flex: 0 0 auto;
    padding: 0.5rem 0.4rem;
    background: var(--dw-panel-alt);
    border: 1px solid var(--dw-border);
    border-top: 3px solid var(--track-color);
    border-radius: 4px;
  }

  .strip.silenced {
    opacity: 0.55;
  }

  .name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.75rem;
    font-weight: 600;
  }

  .pan {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: 100%;
  }

  .pan input {
    width: 100%;
  }

  .fader {
    /* A vertical range input; `direction: rtl` puts the minimum at the bottom. */
    writing-mode: vertical-lr;
    direction: rtl;
    height: 7.5rem;
    accent-color: var(--track-color);
  }

  .fader-row {
    display: flex;
    gap: 0.3rem;
  }

  .value {
    font-family: var(--dw-mono);
    font-size: 0.68rem;
    color: var(--dw-text-dim);
    font-variant-numeric: tabular-nums;
  }

  .buttons {
    display: flex;
    gap: 0.25rem;
  }

  .buttons button {
    width: 1.7rem;
    padding: 0.1rem 0;
    font-size: 0.7rem;
    font-weight: 700;
  }

  .fx {
    width: 100%;
    padding: 0.1rem 0;
    font-size: 0.68rem;
    font-weight: 700;
  }

  .fx.on {
    background: var(--dw-accent);
    border-color: var(--dw-accent);
    color: #000;
  }

  .mute.on {
    background: var(--dw-warn);
    border-color: var(--dw-warn);
    color: #000;
  }

  .solo.on {
    background: var(--dw-ok);
    border-color: var(--dw-ok);
    color: #000;
  }
</style>

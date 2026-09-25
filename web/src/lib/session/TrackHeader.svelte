<script lang="ts">
  // The left-hand header of one timeline row: color, kind, name, mute,
  // solo, volume, delete. Deleting is undoable, so it doesn't ask first.
  import Icon from '../ui/Icon.svelte';
  import NameInput from '../ui/NameInput.svelte';
  import { TRACK_KINDS, VOLUME_RANGE_DB, type Track } from '../project/model';
  import { deleteTrack, formatVolume, updateTrack } from './actions';
  import { TRACK_KIND_ICONS } from './track-kind-icons';

  let { track }: { track: Track } = $props();
</script>

<div class="track-header" style:--track-color={track.color} data-testid="track-header">
  <div class="top">
    <input
      type="color"
      class="swatch"
      value={track.color}
      aria-label={`${track.name} color`}
      oninput={(e) => updateTrack(track.id, 'color', e.currentTarget.value)}
    />
    <span class="kind" title={TRACK_KINDS[track.kind].label}>
      <Icon name={TRACK_KIND_ICONS[track.kind]} size={15} />
    </span>
    <NameInput
      value={track.name}
      label="Track name"
      testid="track-name-input"
      onCommit={(name) => updateTrack(track.id, 'name', name)}
    />
    <button
      type="button"
      class="icon-button delete"
      aria-label={`Delete ${track.name}`}
      onclick={() => deleteTrack(track.id)}
      data-testid="delete-track-button"
    >
      <Icon name="trash" size={14} />
    </button>
  </div>
  <div class="bottom">
    <button
      type="button"
      class="toggle mute"
      class:on={track.muted}
      aria-pressed={track.muted}
      aria-label={`Mute ${track.name}`}
      onclick={() => updateTrack(track.id, 'muted', !track.muted)}
      data-testid="mute-button">M</button
    >
    <button
      type="button"
      class="toggle solo"
      class:on={track.soloed}
      aria-pressed={track.soloed}
      aria-label={`Solo ${track.name}`}
      onclick={() => updateTrack(track.id, 'soloed', !track.soloed)}
      data-testid="solo-button">S</button
    >
    <input
      type="range"
      class="volume"
      min={VOLUME_RANGE_DB[0]}
      max={VOLUME_RANGE_DB[1]}
      step="0.1"
      value={track.volumeDb}
      aria-label={`${track.name} volume`}
      title={formatVolume(track.volumeDb)}
      oninput={(e) => updateTrack(track.id, 'volumeDb', Number(e.currentTarget.value))}
      ondblclick={() => updateTrack(track.id, 'volumeDb', 0)}
    />
  </div>
</div>

<style>
  .track-header {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 0.35rem;
    height: 100%;
    box-sizing: border-box;
    padding: 0.35rem 0.5rem 0.35rem 0.6rem;
    background: var(--dw-panel);
    border-left: 4px solid var(--track-color);
  }

  .top,
  .bottom {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .top :global(.name-input) {
    flex: 1;
    font-size: 0.82rem;
    font-weight: 600;
  }

  .swatch {
    width: 16px;
    height: 16px;
    padding: 0;
    border: none;
    border-radius: 3px;
    background: none;
    cursor: pointer;
  }

  .swatch::-webkit-color-swatch-wrapper {
    padding: 0;
  }

  .swatch::-webkit-color-swatch {
    border: none;
    border-radius: 3px;
  }

  .swatch::-moz-color-swatch {
    border: none;
    border-radius: 3px;
  }

  .kind {
    display: inline-flex;
    color: var(--track-color);
  }

  .icon-button {
    display: inline-flex;
    padding: 0.25rem;
    background: transparent;
    border-color: transparent;
    color: var(--dw-text-dim);
  }

  .delete:hover {
    color: var(--dw-danger);
  }

  .toggle {
    width: 1.6rem;
    padding: 0.1rem 0;
    font-size: 0.7rem;
    font-weight: 700;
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

  .volume {
    flex: 1;
    min-width: 0;
    accent-color: var(--track-color);
  }
</style>

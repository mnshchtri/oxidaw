<script lang="ts">
  // The left-hand header of one timeline row: color, kind, name, mute,
  // solo, volume, delete — and for audio tracks, import, recording (arm,
  // input, monitoring) and a meter, which shows the input while armed.
  // Deleting is undoable, so it doesn't ask first.
  import Icon from '../ui/Icon.svelte';
  import NameInput from '../ui/NameInput.svelte';
  import { armedTracks } from '../audio/armed.svelte';
  import { engineStore } from '../audio/engine-store.svelte';
  import { recording } from '../audio/recording.svelte';
  import { sessionAudio } from '../audio/session-audio.svelte';
  import {
    isAudioClip,
    TRACK_INPUTS,
    TRACK_KINDS,
    VOLUME_RANGE_DB,
    type Project,
    type Track,
    type TrackInput,
  } from '../project/model';
  import { TempoMap } from '../project/tempo';
  import Meter from './Meter.svelte';
  import { createNoteClip, deleteTrack, formatVolume, updateTrack } from './actions';
  import { pianoRoll } from './piano-roll.svelte';
  import { expandedTracks } from './expanded.svelte';
  import { TRACK_KIND_ICONS } from './track-kind-icons';
  import { rack } from '../effects/rack.svelte';

  let { track, project }: { track: Track; project: Project } = $props();

  let fileInput = $state<HTMLInputElement>();
  const armed = $derived(armedTracks.has(track.id));

  function importPicked(input: HTMLInputElement): void {
    // Imported clips start at the playhead, on the nearest beat.
    const map = TempoMap.of(project);
    const start = map.snapBeat(
      map.frameToBeat(engineStore.telemetry.playheadFrames, project.sampleRate),
    );
    for (const file of input.files ?? []) void sessionAudio.importFile(file, track.id, start);
    input.value = ''; // so picking the same file again still fires `change`
  }

  /** The instrument track's note clips, earliest first. */
  const noteClips = $derived(
    track.clips.filter((c) => !isAudioClip(c)).sort((a, b) => a.startBeat - b.startBeat),
  );
  const rollOpen = $derived(noteClips.some((c) => c.id === pianoRoll.clipId));

  /**
   * The Piano roll button: closes the roll if it's showing one of this
   * track's clips, otherwise opens the first clip, making one at the
   * playhead when the track has none — so a new instrument track has an
   * obvious way to its keys and notes.
   */
  function toggleRoll(): void {
    if (rollOpen) {
      pianoRoll.close();
      return;
    }
    const existing = noteClips[0]?.id;
    if (existing) {
      pianoRoll.open(existing);
      return;
    }
    const map = TempoMap.of(project);
    const beat = map.frameToBeat(engineStore.telemetry.playheadFrames, project.sampleRate);
    const created = createNoteClip(track.id, beat);
    if (created) pianoRoll.open(created);
  }
</script>

<div class="track-header" style:--track-color={track.color} data-testid="track-header">
  <div class="top">
    {#if track.kind === 'audio'}
      {@const expanded = expandedTracks.has(track.id)}
      <button
        type="button"
        class="icon-button expand"
        class:expanded
        aria-expanded={expanded}
        aria-label={`${expanded ? 'Hide' : 'Show'} take lanes of ${track.name}`}
        title={expanded ? 'Hide take lanes' : 'Show take lanes'}
        onclick={() => expandedTracks.toggle(track.id)}
        data-testid="expand-button"
      >
        <Icon name="chevron" size={12} />
      </button>
    {/if}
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
    {#if track.kind === 'audio'}
      <button
        type="button"
        class="icon-button"
        aria-label={`Import audio to ${track.name}`}
        title="Import audio (or drop files on the lane)"
        onclick={() => fileInput?.click()}
        data-testid="import-audio-button"
      >
        <Icon name="import" size={14} />
      </button>
      <input
        bind:this={fileInput}
        type="file"
        accept="audio/*,.wav,.flac,.ogg,.mp3"
        multiple
        hidden
        onchange={(e) => importPicked(e.currentTarget)}
        data-testid="import-audio-input"
      />
    {/if}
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
    {#if track.kind === 'instrument'}
      <button
        type="button"
        class="toggle roll"
        class:on={rollOpen}
        aria-pressed={rollOpen}
        aria-label={`Piano roll and keys for ${track.name}`}
        title={rollOpen ? 'Close the piano roll' : 'Open the piano roll and keyboard'}
        onclick={toggleRoll}
        data-testid="track-roll-button">Keys</button
      >
    {/if}
    {#if track.kind === 'audio'}
      <button
        type="button"
        class="toggle arm"
        class:on={armed}
        aria-pressed={armed}
        aria-label={`Arm ${track.name} for recording`}
        title={armed ? 'Armed: Record (R) records this track' : 'Arm for recording'}
        disabled={recording.active}
        onclick={() => void recording.toggleArm(track.id)}
        data-testid="arm-button">●</button
      >
    {/if}
    <button
      type="button"
      class="toggle fx"
      class:on={rack.isShowing({ kind: 'track', trackId: track.id })}
      class:active={track.effects.length > 0}
      aria-pressed={rack.isShowing({ kind: 'track', trackId: track.id })}
      aria-label={`Effects for ${track.name}`}
      title={`Effects (${track.effects.length})`}
      onclick={() => rack.toggle({ kind: 'track', trackId: track.id })}
      data-testid="track-fx-button">FX</button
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
  {#if track.kind === 'audio'}
    <div class="input-row">
      <select
        class="input-select"
        value={track.input}
        aria-label={`${track.name} input`}
        title="Which input channels this track records"
        disabled={recording.active && armed}
        onchange={(e) => updateTrack(track.id, 'input', e.currentTarget.value as TrackInput)}
        data-testid="track-input-select"
      >
        {#each Object.entries(TRACK_INPUTS) as [value, label] (value)}
          <option {value}>{label}</option>
        {/each}
      </select>
      <button
        type="button"
        class="toggle monitor"
        class:on={track.monitor}
        aria-pressed={track.monitor}
        aria-label={`Monitor ${track.name}'s input`}
        title="Hear the input through the track while armed (turn off if the interface monitors directly)"
        onclick={() => updateTrack(track.id, 'monitor', !track.monitor)}
        data-testid="monitor-button">I</button
      >
      {#if armed}
        <Meter trackId="input" orientation="horizontal" label="Input level" />
      {:else}
        <Meter trackId={track.id} orientation="horizontal" label={`${track.name} level`} />
      {/if}
    </div>
  {/if}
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

  .expand {
    padding: 0.2rem 0.05rem;
    margin-right: -0.2rem;
  }

  .expand :global(.icon) {
    transition: rotate 0.1s;
  }

  .expand.expanded :global(.icon) {
    rotate: 90deg;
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

  .fx {
    width: 1.9rem;
  }

  .roll {
    width: 2.4rem;
  }

  .roll.on {
    background: var(--dw-accent, #4f8cff);
    border-color: var(--dw-accent, #4f8cff);
    color: #000;
  }

  .arm {
    color: var(--dw-danger);
  }

  .arm.on {
    background: var(--dw-danger);
    border-color: var(--dw-danger);
    color: #fff;
  }

  .monitor.on {
    background: var(--dw-accent);
    border-color: var(--dw-accent);
    color: #000;
  }

  .input-row {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .input-select {
    padding: 0 0.15rem;
    font-size: 0.68rem;
  }

  .fx.active:not(.on) {
    color: var(--dw-accent);
  }

  .fx.on {
    background: var(--dw-accent);
    border-color: var(--dw-accent);
    color: #000;
  }

  .volume {
    flex: 1;
    min-width: 0;
    accent-color: var(--track-color);
  }
</style>

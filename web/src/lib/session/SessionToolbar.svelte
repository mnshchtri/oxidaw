<script lang="ts">
  // Session toolbar: back to the hub, project name, undo/redo, transport,
  // snap, timecode, tempo and meter, save state, Export (ADR-0018 §5) and
  // the panel toggles. The tempo
  // and meter fields edit the entry in effect at the playhead, or the
  // selected marker (ADR-0010 §6).
  //
  // Return to start (Home), Play/Pause (Space) and Record (R); clicking
  // the ruler seeks anywhere. The metronome and count-in toggles sit next
  // to Record (ADR-0014 §2), then Loop (L) and Punch (P) (ADR-0015 §1).
  import Icon from '../ui/Icon.svelte';
  import NameInput from '../ui/NameInput.svelte';
  import { engineStore } from '../audio/engine-store.svelte';
  import { metronome } from '../audio/metronome.svelte';
  import { recording } from '../audio/recording.svelte';
  import { renameProject, setTempo, setTimeSignature } from '../project/edits';
  import { TEMPO_RANGE_BPM, TIME_SIGNATURE_DENOMINATORS, type Project } from '../project/model';
  import { sessionStore } from '../project/session-store.svelte';
  import { TempoMap } from '../project/tempo';
  import { hubHref } from '../router.svelte';
  import {
    loopLockedReason,
    meterChangeAt,
    tempoPointAt,
    toggleLoop,
    togglePunch,
  } from './actions';
  import ExportMenu from './ExportMenu.svelte';
  import { snap } from './snap.svelte';
  import { formatBarsBeats, formatClock } from './timecode';
  import { sync } from '../sync/sync.svelte';

  let {
    project,
    playheadSec,
    mixerOpen = $bindable(),
    engineOpen = $bindable(),
    inputOpen = $bindable(),
  }: {
    project: Project;
    playheadSec: number;
    mixerOpen: boolean;
    engineOpen: boolean;
    inputOpen: boolean;
  } = $props();

  const history = $derived(sessionStore.history);
  const tempo = $derived(TempoMap.of(project));
  const tempoPoint = $derived(tempoPointAt(project, engineStore.telemetry.playheadFrames));
  const meter = $derived(meterChangeAt(project, engineStore.telemetry.playheadFrames));
  const loopLocked = $derived(loopLockedReason(project));

  const SAVE_LABELS = {
    saved: 'Saved',
    pending: 'Unsaved changes',
    saving: 'Saving…',
    error: 'Save failed',
  } as const;

  // Only for projects in the account; the rest are just saved.
  const SYNC_LABELS = {
    syncing: 'Syncing…',
    synced: 'Synced',
    offline: 'Offline — will sync',
    conflict: 'Changed elsewhere',
    error: 'Sync failed',
  } as const;
  const syncState = $derived(sync.status[project.id] ?? null);

  function commitTempo(input: HTMLInputElement): void {
    const bpm = Number(input.value);
    // An empty field reads as 0, which the range check rejects too.
    if (input.value !== '' && bpm >= TEMPO_RANGE_BPM[0] && bpm <= TEMPO_RANGE_BPM[1]) {
      if (bpm !== tempoPoint.bpm) sessionStore.apply(setTempo(project, tempoPoint.beat, bpm));
    } else {
      input.value = String(tempoPoint.bpm);
    }
  }

  function commitNumerator(input: HTMLInputElement): void {
    const numerator = Number(input.value);
    if (Number.isInteger(numerator) && numerator >= 1 && numerator <= 32) {
      if (numerator !== meter.numerator) {
        sessionStore.apply(
          setTimeSignature(project, meter.bar, { numerator, denominator: meter.denominator }),
        );
      }
    } else {
      input.value = String(meter.numerator);
    }
  }
</script>

<header class="toolbar" data-testid="session-toolbar">
  <div class="group">
    <a class="icon-link" href={hubHref()} aria-label="Back to projects" data-testid="back-to-hub">
      <Icon name="back" size={18} />
    </a>
    <NameInput
      value={project.name}
      label="Project name"
      testid="session-project-name"
      onCommit={(name) => sessionStore.apply(renameProject(project, name))}
    />
  </div>

  <div class="group">
    <button
      type="button"
      class="icon-button"
      disabled={!history?.canUndo}
      title={history?.undoLabel ? `Undo ${history.undoLabel} (Ctrl+Z)` : 'Undo (Ctrl+Z)'}
      aria-label="Undo"
      onclick={() => sessionStore.undo()}
      data-testid="undo-button"
    >
      <Icon name="undo" size={16} />
    </button>
    <button
      type="button"
      class="icon-button"
      disabled={!history?.canRedo}
      title={history?.redoLabel
        ? `Redo ${history.redoLabel} (Ctrl+Shift+Z)`
        : 'Redo (Ctrl+Shift+Z)'}
      aria-label="Redo"
      onclick={() => sessionStore.redo()}
      data-testid="redo-button"
    >
      <Icon name="redo" size={16} />
    </button>
    <button
      type="button"
      class="panel-toggle"
      class:on={snap.enabled}
      aria-pressed={snap.enabled}
      title="Snap clips to the beat grid (G); hold Alt while dragging to ignore it"
      onclick={() => snap.toggle()}
      data-testid="snap-toggle"
    >
      Snap
    </button>
  </div>

  <div class="group transport">
    <button
      type="button"
      class="icon-button"
      onclick={() => engineStore.seek(0)}
      disabled={engineStore.engineState !== 'ready'}
      aria-label="Return to start"
      title="Return to start (Home)"
      data-testid="return-to-start-button"
    >
      <Icon name="to-start" size={16} />
    </button>
    <button
      type="button"
      class="play"
      class:playing={engineStore.playing}
      onclick={() => recording.togglePlay()}
      disabled={engineStore.engineState === 'loading' ||
        recording.state === 'stopping' ||
        metronome.calibrating}
      aria-label={engineStore.playing ? 'Pause' : 'Play'}
      title="Play/Pause (Space)"
      data-testid="session-play-button"
    >
      <Icon name={engineStore.playing ? 'pause' : 'play'} size={16} />
    </button>
    <button
      type="button"
      class="record"
      class:recording={recording.state === 'recording'}
      onclick={() => recording.toggleRecord()}
      disabled={recording.state === 'starting' ||
        recording.state === 'stopping' ||
        (recording.state === 'idle' && recording.blockedReason !== null)}
      class:counting-in={recording.state === 'recording' && engineStore.telemetry.countingIn}
      aria-label={recording.state === 'recording' ? 'Stop recording' : 'Record'}
      aria-pressed={recording.state === 'recording'}
      title={recording.state === 'idle' && recording.blockedReason
        ? recording.blockedReason
        : 'Record (R)'}
      data-testid="record-button"
      data-state={recording.state}
      data-counting-in={engineStore.telemetry.countingIn}
    >
      <span class="record-dot"></span>
    </button>
    <button
      type="button"
      class="panel-toggle"
      class:on={metronome.enabled}
      aria-pressed={metronome.enabled}
      title="Metronome: click on every beat while playing and recording"
      onclick={() => metronome.toggle()}
      data-testid="metronome-toggle"
    >
      Click
    </button>
    <button
      type="button"
      class="panel-toggle"
      class:on={metronome.countIn}
      aria-pressed={metronome.countIn}
      title="Count-in: one bar of clicks before recording starts"
      onclick={() => metronome.toggleCountIn()}
      data-testid="count-in-toggle"
    >
      Count-in
    </button>
    <button
      type="button"
      class="panel-toggle loop"
      class:on={project.loopEnabled}
      aria-pressed={project.loopEnabled}
      disabled={loopLocked !== null}
      title={loopLocked ?? 'Loop: play the loop region over and over (L)'}
      onclick={toggleLoop}
      data-testid="loop-toggle"
    >
      Loop
    </button>
    <button
      type="button"
      class="panel-toggle punch"
      class:on={project.punchEnabled}
      aria-pressed={project.punchEnabled}
      disabled={loopLocked !== null}
      title={loopLocked ?? 'Punch: record only inside the loop region (P)'}
      onclick={togglePunch}
      data-testid="punch-toggle"
    >
      Punch
    </button>
    <output class="timecode" data-testid="session-timecode">
      <span class="bars">{formatBarsBeats(playheadSec, tempo)}</span>
      <span class="clock">{formatClock(playheadSec)}</span>
    </output>
    {#if engineStore.engineState === 'error'}
      <span class="engine-error" role="alert" title={engineStore.errorMessage ?? ''}>
        Audio engine failed to start
      </span>
    {/if}
  </div>

  <div class="group meter">
    <label>
      <input
        type="number"
        class="tempo"
        min={TEMPO_RANGE_BPM[0]}
        max={TEMPO_RANGE_BPM[1]}
        step="0.01"
        value={tempoPoint.bpm}
        aria-label="Tempo (BPM)"
        onchange={(e) => commitTempo(e.currentTarget)}
        data-testid="session-tempo"
      />
      BPM
    </label>
    <span class="time-signature">
      <input
        type="number"
        min="1"
        max="32"
        value={meter.numerator}
        aria-label="Beats per bar"
        onchange={(e) => commitNumerator(e.currentTarget)}
      />
      /
      <select
        value={meter.denominator}
        aria-label="Beat unit"
        onchange={(e) =>
          sessionStore.apply(
            setTimeSignature(project, meter.bar, {
              numerator: meter.numerator,
              denominator: Number(e.currentTarget.value),
            }),
          )}
      >
        {#each TIME_SIGNATURE_DENOMINATORS as d (d)}
          <option value={d}>{d}</option>
        {/each}
      </select>
    </span>
  </div>

  <div class="group end">
    <span
      class="save-state"
      class:error={sessionStore.saveState === 'error'}
      title={sessionStore.saveState === 'error' ? (sessionStore.errorMessage ?? '') : ''}
      data-testid="save-state"
      data-save-state={sessionStore.saveState}>{SAVE_LABELS[sessionStore.saveState]}</span
    >
    {#if syncState}
      <span
        class="save-state"
        class:error={syncState === 'error' || syncState === 'conflict'}
        data-testid="sync-state"
        title={sync.problem[project.id]}
        data-sync-state={syncState}>{SYNC_LABELS[syncState]}</span
      >
    {/if}
    <ExportMenu {project} />
    <button
      type="button"
      class="panel-toggle"
      class:on={mixerOpen}
      aria-pressed={mixerOpen}
      onclick={() => (mixerOpen = !mixerOpen)}
      data-testid="mixer-toggle"
    >
      <Icon name="sliders" size={14} /> Mixer
    </button>
    <button
      type="button"
      class="panel-toggle"
      class:on={engineOpen}
      aria-pressed={engineOpen}
      onclick={() => (engineOpen = !engineOpen)}
      data-testid="engine-drawer-toggle"
    >
      <Icon name="engine" size={14} /> Engine
    </button>
    <button
      type="button"
      class="panel-toggle"
      class:on={inputOpen}
      aria-pressed={inputOpen}
      onclick={() => (inputOpen = !inputOpen)}
      data-testid="input-drawer-toggle"
    >
      <Icon name="mic" size={14} /> Input
    </button>
  </div>
</header>

<style>
  .toolbar {
    display: flex;
    align-items: center;
    gap: 1.25rem;
    padding: 0.45rem 0.8rem;
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
    font-size: 0.8rem;
    flex-wrap: wrap;
  }

  .group {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }

  .group :global(.name-input) {
    width: 14rem;
    font-weight: 600;
    font-size: 0.9rem;
  }

  .end {
    margin-left: auto;
  }

  .icon-link,
  .icon-button {
    display: inline-flex;
    padding: 0.3rem;
    color: var(--dw-text-dim);
    border-radius: 4px;
  }

  .icon-link:hover {
    color: var(--dw-text);
    background: var(--dw-panel-alt);
  }

  .play {
    display: inline-flex;
    padding: 0.4rem 0.7rem;
  }

  .play.playing {
    color: var(--dw-ok);
    border-color: var(--dw-ok);
  }

  .record {
    display: inline-flex;
    align-items: center;
    padding: 0.4rem 0.7rem;
  }

  .record-dot {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--dw-danger);
  }

  .record:disabled .record-dot {
    opacity: 0.4;
  }

  .record.recording {
    border-color: var(--dw-danger);
    background: color-mix(in srgb, var(--dw-danger) 25%, transparent);
  }

  .record.recording .record-dot {
    animation: pulse 1s ease-in-out infinite alternate;
  }

  /* Waiting for the count-in to end: armed, not yet capturing. */
  .record.counting-in {
    background: transparent;
  }

  .record.counting-in .record-dot {
    animation-duration: 0.25s;
  }

  @keyframes pulse {
    to {
      opacity: 0.35;
    }
  }

  .timecode {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    min-width: 6.5rem;
    padding: 0.15rem 0.6rem;
    font-family: var(--dw-mono);
    font-variant-numeric: tabular-nums;
    background: var(--dw-bg);
    border: 1px solid var(--dw-border);
    border-radius: 4px;
  }

  .bars {
    font-size: 0.95rem;
    color: var(--dw-text);
  }

  .clock {
    font-size: 0.68rem;
    color: var(--dw-text-dim);
  }

  .engine-error {
    color: var(--dw-danger);
  }

  .meter label {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    color: var(--dw-text-dim);
  }

  .tempo {
    width: 4.5rem;
  }

  .time-signature {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  .time-signature input {
    width: 3rem;
  }

  .save-state {
    color: var(--dw-text-dim);
    font-size: 0.75rem;
  }

  .save-state.error {
    color: var(--dw-danger);
  }

  .panel-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }

  .panel-toggle.on {
    border-color: var(--dw-accent);
    color: var(--dw-accent);
  }

  /* The loop region's own colours: orange for Loop, red for Punch. */
  .panel-toggle.loop.on {
    border-color: var(--dw-warn);
    color: var(--dw-warn);
  }

  .panel-toggle.punch.on {
    border-color: var(--dw-danger);
    color: var(--dw-danger);
  }
</style>

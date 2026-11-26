<script lang="ts">
  // A DAW session for one project (`#/project/<id>`). Opens the project
  // from IndexedDB and its audio from OPFS, owns the engine's lifetime
  // while the session is open, and hosts the toolbar, timeline, mixer, and
  // engine diagnostics drawer.
  import { untrack } from 'svelte';
  import AudioPanel from '../audio/AudioPanel.svelte';
  import InputPanel from '../audio/InputPanel.svelte';
  import { engineStore } from '../audio/engine-store.svelte';
  import { recording } from '../audio/recording.svelte';
  import { sessionAudio } from '../audio/session-audio.svelte';
  import { sessionStore } from '../project/session-store.svelte';
  import ConflictDialog from '../sync/ConflictDialog.svelte';
  import { sync } from '../sync/sync.svelte';
  import { hubHref } from '../router.svelte';
  import Mixer from './Mixer.svelte';
  import EffectRack from '../effects/EffectRack.svelte';
  import { rack } from '../effects/rack.svelte';
  import SessionToolbar from './SessionToolbar.svelte';
  import PianoRoll from './PianoRoll.svelte';
  import Timeline from './Timeline.svelte';
  import { TempoMap } from '../project/tempo';
  import {
    copySelection,
    cutSelection,
    deleteSelection,
    duplicateSelection,
    pasteClipboard,
    splitSelection,
    toggleLoop,
    toggleMuteSelection,
    togglePunch,
  } from './actions';
  import { clipboard } from './clipboard.svelte';
  import { pianoRoll } from './piano-roll.svelte';
  import { selection } from './selection.svelte';
  import { snap } from './snap.svelte';
  import { playheadSeconds } from './timecode';

  let { projectId }: { projectId: string } = $props();

  let mixerOpen = $state(true);
  let engineOpen = $state(false);
  let inputOpen = $state(false);

  $effect(() => {
    void sessionStore.open(projectId);
    return () => {
      void sessionStore.close();
      void engineStore.dispose();
    };
  });

  // The loaded project's id: changes when a project finishes opening, not
  // on every edit, so the audio is opened once per project.
  const readyProjectId = $derived(
    sessionStore.status === 'ready' ? (sessionStore.project?.id ?? null) : null,
  );

  $effect(() => {
    if (readyProjectId === null) return;
    clipboard.openProject(readyProjectId);
    // `untrack`: open() reads the whole project; without it every edit
    // would re-run this effect and reopen the audio.
    untrack(() => {
      if (sessionStore.project) sessionAudio.open(sessionStore.project);
    });
    void sync.watch(readyProjectId);
    return () => {
      recording.abort();
      sessionAudio.close();
      selection.current = null;
      rack.target = null;
      pianoRoll.close();
    };
  });

  // The playhead keeps its beat when the tempo map changes, by edit, undo
  // or redo (ADR-0010 §4): read its beat under the old map, seek to that
  // beat under the new one. Meter edits don't move beats in time, so only
  // the tempo map matters. Not reactive state: it's the previous value.
  let previousTempo: { projectId: string; key: string; map: TempoMap } | null = null;

  $effect(() => {
    const project = sessionStore.project;
    if (!project || sessionStore.status !== 'ready') return;
    // Serialising reads every point, so any tempo edit re-runs this.
    const key = JSON.stringify(project.tempoMap);
    untrack(() => {
      const map = TempoMap.of(project);
      const previous = previousTempo;
      previousTempo = { projectId: project.id, key, map };
      if (previous?.projectId !== project.id || previous.key === key) return;
      const beat = previous.map.frameToBeat(
        engineStore.telemetry.playheadFrames,
        project.sampleRate,
      );
      engineStore.seek(map.beatToFrame(beat, project.sampleRate));
    });
  });

  const playheadSec = $derived(
    playheadSeconds(engineStore.telemetry.playheadFrames, engineStore.sampleRate),
  );

  function isTextEntry(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target instanceof HTMLInputElement) {
      return !['range', 'color', 'checkbox', 'radio', 'button'].includes(target.type);
    }
    return target instanceof HTMLTextAreaElement || target.isContentEditable;
  }

  function onKeydown(event: KeyboardEvent): void {
    // Text fields keep their own undo and their own space bar.
    if (isTextEntry(event.target)) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'z') {
      event.preventDefault();
      if (event.shiftKey) sessionStore.redo();
      else sessionStore.undo();
    } else if (mod && key === 'y') {
      event.preventDefault();
      sessionStore.redo();
    } else if (key === 'home' && !mod) {
      event.preventDefault();
      engineStore.seek(0);
    } else if ((key === 'delete' || key === 'backspace') && !mod) {
      if (deleteSelection()) event.preventDefault();
    } else if (key === ' ' && !mod) {
      // A focused button or select would otherwise also act on Space.
      if (event.target instanceof HTMLButtonElement || event.target instanceof HTMLSelectElement) {
        return;
      }
      event.preventDefault();
      recording.togglePlay();
    } else if (key === 'r' && !mod && !event.altKey && !event.repeat) {
      event.preventDefault();
      recording.toggleRecord();
    } else if (mod && key === 'd') {
      // Always prevented: Ctrl+D would otherwise bookmark the page.
      event.preventDefault();
      if (!event.repeat) duplicateSelection();
    } else if (mod && (key === 'c' || key === 'x')) {
      // Nothing selected: the browser's own copy and cut still work.
      if (!event.repeat && (key === 'c' ? copySelection() : cutSelection())) {
        event.preventDefault();
      }
    } else if (mod && key === 'v') {
      if (!event.repeat && pasteClipboard()) event.preventDefault();
    } else if (!mod && !event.altKey && !event.repeat && ['s', 'm', 'g', 'l', 'p'].includes(key)) {
      event.preventDefault();
      if (key === 's') splitSelection();
      else if (key === 'm') toggleMuteSelection();
      else if (key === 'l') toggleLoop();
      else if (key === 'p') togglePunch();
      else snap.toggle();
    }
  }
</script>

<!--
  `pagehide` rather than `beforeunload`: it also fires when a mobile
  browser discards the tab, and it doesn't disable the back/forward cache.
-->
<svelte:window onkeydown={onKeydown} onpagehide={() => void sessionStore.flush()} />

{#if sessionStore.status === 'ready' && sessionStore.project}
  <div class="session" data-testid="session-view">
    <SessionToolbar
      project={sessionStore.project}
      {playheadSec}
      bind:mixerOpen
      bind:engineOpen
      bind:inputOpen
    />
    {#if sync.conflict?.id === sessionStore.project.id}
      <ConflictDialog />
    {/if}
    {#if !sessionAudio.canPlay}
      <p class="notice" data-testid="playback-unavailable">
        Clips can't play in this browser session: clip playback needs cross-origin isolation
        (SharedArrayBuffer). Your project and audio files are still safe.
      </p>
    {/if}
    {#if sessionAudio.importing > 0}
      <p class="notice" data-testid="import-progress">
        Importing {sessionAudio.importing} file{sessionAudio.importing === 1 ? '' : 's'}…
      </p>
    {/if}
    {#if sessionAudio.importError}
      <p class="notice error" role="alert" data-testid="import-error">
        {sessionAudio.importError}
        <button type="button" onclick={() => (sessionAudio.importError = null)}>Dismiss</button>
      </p>
    {/if}
    {#if recording.error}
      <p class="notice error" role="alert" data-testid="recording-error">
        {recording.error}
        <button type="button" onclick={() => (recording.error = null)}>Dismiss</button>
      </p>
    {/if}
    {#if clipboard.skipped > 0}
      <p class="notice" role="status" data-testid="paste-skipped">
        {clipboard.skipped === 1
          ? '1 copied clip had no track to go to and wasn’t pasted.'
          : `${clipboard.skipped} copied clips had no track to go to and weren’t pasted.`}
        <button type="button" onclick={() => (clipboard.skipped = 0)}>Dismiss</button>
      </p>
    {/if}
    {#if sessionAudio.syncStatus.tracksWithoutSlot > 0 || sessionAudio.syncStatus.clipsDropped > 0 || sessionAudio.syncStatus.notesDropped > 0}
      <p class="notice" data-testid="engine-limits">
        Some audio won't play: the engine plays up to 64 tracks, 1024 clips and 1024 notes.
      </p>
    {/if}
    {#if sessionAudio.syncStatus.effectsDropped > 0}
      <p class="notice" data-testid="effect-limits">
        Some effects are bypassed: the engine runs up to 256 effects in a session.
      </p>
    {/if}
    <Timeline project={sessionStore.project} {playheadSec} />
    {#if pianoRoll.clipId !== null}
      <PianoRoll project={sessionStore.project} />
    {/if}
    {#if rack.target}
      <EffectRack project={sessionStore.project} />
    {/if}
    {#if mixerOpen}
      <Mixer project={sessionStore.project} />
    {/if}
    {#if inputOpen}
      <div class="engine-drawer">
        <InputPanel />
      </div>
    {/if}
    {#if engineOpen}
      <div class="engine-drawer">
        <AudioPanel />
      </div>
    {/if}
  </div>
{:else}
  <div class="status" data-testid="session-status">
    {#if sessionStore.status === 'missing'}
      <p>This project doesn't exist in this browser. It may have been deleted.</p>
      <a href={hubHref()}>Back to projects</a>
    {:else if sessionStore.status === 'error'}
      <p class="error">Could not open the project: {sessionStore.errorMessage}</p>
      <a href={hubHref()}>Back to projects</a>
    {:else}
      <p>Opening project…</p>
    {/if}
  </div>
{/if}

<style>
  .session {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  .session > :global(.timeline) {
    flex: 1;
    min-height: 0;
  }

  .engine-drawer {
    max-height: 40%;
    overflow: auto;
    border-top: 1px solid var(--dw-border);
  }

  .notice {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    margin: 0;
    padding: 0.35rem 0.8rem;
    font-size: 0.78rem;
    color: var(--dw-warn);
    background: var(--dw-panel);
    border-bottom: 1px solid var(--dw-border);
  }

  .notice.error {
    color: var(--dw-danger);
  }

  .notice button {
    padding: 0.1rem 0.5rem;
    font-size: 0.72rem;
  }

  .status {
    padding: 3rem 1.5rem;
    text-align: center;
    color: var(--dw-text-dim);
  }

  .status a {
    color: var(--dw-accent);
  }

  .error {
    color: var(--dw-danger);
  }
</style>

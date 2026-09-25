<script lang="ts">
  // A DAW session for one project (`#/project/<id>`). Opens the project
  // from IndexedDB, owns the engine's lifetime while the session is open,
  // and hosts the toolbar, timeline, mixer, and engine diagnostics drawer.
  import AudioPanel from '../audio/AudioPanel.svelte';
  import { engineStore } from '../audio/engine-store.svelte';
  import { sessionStore } from '../project/session-store.svelte';
  import { hubHref } from '../router.svelte';
  import Mixer from './Mixer.svelte';
  import SessionToolbar from './SessionToolbar.svelte';
  import Timeline from './Timeline.svelte';
  import { playheadSeconds } from './timecode';

  let { projectId }: { projectId: string } = $props();

  let mixerOpen = $state(true);
  let engineOpen = $state(false);

  $effect(() => {
    void sessionStore.open(projectId);
    return () => {
      void sessionStore.close();
      void engineStore.dispose();
    };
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
    } else if (key === ' ' && !mod) {
      // A focused button or select would otherwise also act on Space.
      if (event.target instanceof HTMLButtonElement || event.target instanceof HTMLSelectElement) {
        return;
      }
      event.preventDefault();
      if (engineStore.playing) engineStore.pauseSession();
      else void engineStore.playSession();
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
    <SessionToolbar project={sessionStore.project} {playheadSec} bind:mixerOpen bind:engineOpen />
    <Timeline project={sessionStore.project} {playheadSec} />
    {#if mixerOpen}
      <Mixer tracks={sessionStore.project.tracks} />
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

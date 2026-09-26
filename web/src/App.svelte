<script lang="ts">
  // App root: the current route — the project hub (`#/`) or a DAW session
  // (`#/project/<id>`), per docs/adr/0008 — under a cross-origin isolation
  // warning when the app runs degraded. Uses Svelte 5 runes per docs/adr/0003.

  import { currentIsolationStatus } from './lib/cross-origin-isolation';
  import ProjectHub from './lib/hub/ProjectHub.svelte';
  import IsolationStatus from './lib/ui/IsolationStatus.svelte';
  import SessionView from './lib/session/SessionView.svelte';
  import { router } from './lib/router.svelte';

  // Read once: cross-origin isolation is fixed for the lifetime of a document,
  // so there is nothing to react to. See src/lib/cross-origin-isolation.ts.
  const isolation = currentIsolationStatus();
</script>

<div class="app-root">
  <!-- Only when something is wrong; the Engine drawer always shows it. -->
  {#if !isolation.usable}
    <IsolationStatus {isolation} />
  {/if}

  <div class="route">
    {#if router.route.name === 'session'}
      <!-- Keyed so switching projects tears the old session down (save, dispose engine) first. -->
      {#key router.route.projectId}
        <SessionView projectId={router.route.projectId} />
      {/key}
    {:else}
      <ProjectHub />
    {/if}
  </div>
</div>

<style>
  .app-root {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }

  .route {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
</style>

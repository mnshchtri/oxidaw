<script lang="ts">
  // The landing page (docs/adr/0008): lists this browser's projects and
  // creates new ones. Projects live in IndexedDB; when the server offers
  // accounts (ADR-0017), the account panel signs in. Syncing projects to
  // the account arrives in M5b.
  import { onMount } from 'svelte';
  import AccountPanel from '../account/AccountPanel.svelte';
  import Icon from '../ui/Icon.svelte';
  import {
    createProject,
    DEFAULT_PROJECT_OPTIONS,
    TEMPO_RANGE_BPM,
    TIME_SIGNATURE_DENOMINATORS,
    validateProject,
  } from '../project/model';
  import {
    deleteProject,
    listProjects,
    requestPersistentStorage,
    saveProject,
    type ProjectSummary,
  } from '../project/storage';
  import { router, sessionHref } from '../router.svelte';

  const SAMPLE_RATES = [44_100, 48_000, 88_200, 96_000];

  let projects = $state<ProjectSummary[] | null>(null);
  let listError = $state<string | null>(null);

  let creating = $state(false);
  let form = $state(structuredClone(DEFAULT_PROJECT_OPTIONS));
  let formError = $state<string | null>(null);

  let confirmingDeleteId = $state<string | null>(null);

  async function refresh(): Promise<void> {
    try {
      projects = await listProjects();
      listError = null;
    } catch (error) {
      listError = error instanceof Error ? error.message : String(error);
    }
  }

  onMount(() => {
    void refresh();
  });

  function openForm(): void {
    form = structuredClone(DEFAULT_PROJECT_OPTIONS);
    formError = null;
    creating = true;
  }

  async function create(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const project = createProject(form);
    const problem = validateProject(project);
    if (problem) {
      formError = problem;
      return;
    }
    // Asked here, inside a click, rather than on page load: Firefox shows
    // a permission prompt for it, which should follow a user action.
    void requestPersistentStorage();
    try {
      await saveProject(project);
    } catch (error) {
      formError = error instanceof Error ? error.message : String(error);
      return;
    }
    router.go(sessionHref(project.id));
  }

  async function remove(id: string): Promise<void> {
    confirmingDeleteId = null;
    try {
      await deleteProject(id);
    } catch (error) {
      listError = error instanceof Error ? error.message : String(error);
    }
    await refresh();
  }

  function formatDate(ms: number): string {
    return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
</script>

<main class="hub" data-testid="project-hub">
  <header class="hub-header">
    <div class="brand">
      <Icon name="logo-mark" size={24} />
      <h1>oxidaw</h1>
    </div>
    <div class="header-actions">
      <AccountPanel />
      <button type="button" class="primary" onclick={openForm} data-testid="new-project-button">
        <Icon name="plus" size={14} /> New project
      </button>
    </div>
  </header>

  {#if creating}
    <form class="new-project" onsubmit={create} data-testid="new-project-form">
      <h2>New project</h2>
      <label>
        Name
        <input
          type="text"
          bind:value={form.name}
          maxlength="100"
          data-testid="project-name-input"
        />
      </label>
      <div class="row">
        <label>
          Tempo (BPM)
          <input
            type="number"
            min={TEMPO_RANGE_BPM[0]}
            max={TEMPO_RANGE_BPM[1]}
            step="0.01"
            bind:value={form.tempoBpm}
            data-testid="project-tempo-input"
          />
        </label>
        <label>
          Time signature
          <span class="time-signature">
            <input
              type="number"
              min="1"
              max="32"
              bind:value={form.timeSignature.numerator}
              aria-label="Beats per bar"
            />
            /
            <select bind:value={form.timeSignature.denominator} aria-label="Beat unit">
              {#each TIME_SIGNATURE_DENOMINATORS as d (d)}
                <option value={d}>{d}</option>
              {/each}
            </select>
          </span>
        </label>
        <label>
          Sample rate
          <select bind:value={form.sampleRate}>
            {#each SAMPLE_RATES as rate (rate)}
              <option value={rate}>{rate / 1000} kHz</option>
            {/each}
          </select>
        </label>
      </div>
      {#if formError}
        <p class="error" role="alert">{formError}</p>
      {/if}
      <div class="actions">
        <button type="button" onclick={() => (creating = false)}>Cancel</button>
        <button type="submit" class="primary" data-testid="create-project-button">Create</button>
      </div>
    </form>
  {/if}

  <section class="projects">
    <h2>Your projects</h2>
    <p class="note">Projects are saved in this browser only. Clearing site data removes them.</p>

    {#if listError}
      <p class="error" role="alert">Could not read projects: {listError}</p>
    {:else if projects === null}
      <p class="note">Loading…</p>
    {:else if projects.length === 0}
      <p class="empty" data-testid="no-projects">No projects yet. Create one to start a session.</p>
    {:else}
      <ul class="project-list" data-testid="project-list">
        {#each projects as project (project.id)}
          <li data-testid="project-item">
            <a href={sessionHref(project.id)} class="project-link">
              <span class="project-name">{project.name}</span>
              <span class="meta">
                {project.trackCount}
                {project.trackCount === 1 ? 'track' : 'tracks'} · edited {formatDate(
                  project.updatedAtMs,
                )}
              </span>
            </a>
            {#if confirmingDeleteId === project.id}
              <span class="confirm">
                Delete permanently?
                <button type="button" class="danger" onclick={() => remove(project.id)}>
                  Delete
                </button>
                <button type="button" onclick={() => (confirmingDeleteId = null)}>Keep</button>
              </span>
            {:else}
              <button
                type="button"
                class="icon-button"
                onclick={() => (confirmingDeleteId = project.id)}
                aria-label={`Delete ${project.name}`}
              >
                <Icon name="trash" size={16} />
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
</main>

<style>
  .hub {
    max-width: 52rem;
    margin: 0 auto;
    padding: 2rem 1.5rem;
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  .hub-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    color: var(--dw-accent);
  }

  h1 {
    margin: 0;
    font-size: 1.5rem;
    color: var(--dw-text);
    letter-spacing: 0.02em;
  }

  h2 {
    margin: 0 0 0.25rem;
    font-size: 1rem;
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .hub-header button {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .new-project {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    padding: 1.25rem;
    background: var(--dw-panel);
    border: 1px solid var(--dw-border);
    border-radius: 8px;
  }

  .new-project label {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    font-size: 0.8rem;
    color: var(--dw-text-dim);
  }

  .new-project .row {
    display: flex;
    gap: 1.25rem;
    flex-wrap: wrap;
  }

  .time-signature {
    display: flex;
    align-items: center;
    gap: 0.35rem;
  }

  .time-signature input {
    width: 3.5rem;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
  }

  .note,
  .empty {
    margin: 0 0 0.75rem;
    font-size: 0.8rem;
    color: var(--dw-text-dim);
  }

  .error {
    margin: 0;
    color: var(--dw-danger);
    font-size: 0.8rem;
  }

  .project-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .project-list li {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.4rem 0.6rem 0.4rem 0;
    background: var(--dw-panel);
    border: 1px solid var(--dw-border);
    border-radius: 6px;
  }

  .project-link {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    padding: 0.35rem 0.9rem;
    color: inherit;
    text-decoration: none;
  }

  .project-link:hover .project-name {
    color: var(--dw-accent);
  }

  .project-name {
    font-weight: 600;
  }

  .meta {
    font-size: 0.75rem;
    color: var(--dw-text-dim);
  }

  .confirm {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.8rem;
    color: var(--dw-danger);
  }

  .icon-button {
    display: inline-flex;
    padding: 0.35rem;
    background: transparent;
    border-color: transparent;
    color: var(--dw-text-dim);
  }

  .icon-button:hover {
    color: var(--dw-danger);
  }
</style>

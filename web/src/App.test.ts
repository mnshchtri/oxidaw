import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import type { IsolationStatus } from './lib/cross-origin-isolation';

// Lets a test pin the isolation status App reads. Left unset, App uses the
// real probe against happy-dom's global scope.
const probe = vi.hoisted(() => ({ status: null as IsolationStatus | null }));

vi.mock('./lib/cross-origin-isolation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/cross-origin-isolation')>();
  return {
    ...actual,
    currentIsolationStatus: (): IsolationStatus => probe.status ?? actual.currentIsolationStatus(),
  };
});

// Imported after vi.mock so the mismatch test builds its status with the real
// implementation rather than restating the message by hand.
const { describeIsolation } = await import('./lib/cross-origin-isolation');
const App = (await import('./App.svelte')).default;
const { createProject, DEFAULT_PROJECT_OPTIONS } = await import('./lib/project/model');
const { loadProject, saveProject } = await import('./lib/project/storage');

// testing-library only auto-cleans when vitest runs with `globals: true`,
// which this config doesn't. Without this, each render leaks into the next
// test's document and `getBy*` throws "found multiple elements".
afterEach(() => {
  cleanup();
  probe.status = null;
  location.hash = '';
});

/** Resolves once the router has seen the hash change. */
async function navigate(hash: string): Promise<void> {
  location.hash = hash;
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('App shell', () => {
  it('opens on the project hub', async () => {
    const { getByTestId, getByText } = render(App);
    expect(getByText('oxidaw')).toBeTruthy();
    expect(getByTestId('project-hub')).toBeTruthy();
    await waitFor(() => expect(getByTestId('new-project-button')).toBeTruthy());
  });

  it('creates a project and opens its empty session', async () => {
    const { getByTestId } = render(App);
    await fireEvent.click(getByTestId('new-project-button'));
    await fireEvent.input(getByTestId('project-name-input'), { target: { value: 'Song idea' } });
    // Submit the form itself: happy-dom doesn't turn a submit-button click
    // into a submit event. The button path is covered by the e2e suite.
    await fireEvent.submit(getByTestId('new-project-form'));

    await waitFor(() => expect(location.hash).toMatch(/^#\/project\/[0-9a-f-]{36}$/));
    await waitFor(() => expect(getByTestId('empty-session')).toBeTruthy());
    expect((getByTestId('session-project-name') as HTMLInputElement).value).toBe('Song idea');
  });

  it('adds a track with undo/redo, and autosaves it', async () => {
    const project = createProject(DEFAULT_PROJECT_OPTIONS);
    await saveProject(project);
    await navigate(`#/project/${project.id}`);

    const { getByTestId, getAllByTestId, queryAllByTestId } = render(App);
    await waitFor(() => expect(getByTestId('empty-session')).toBeTruthy());

    await fireEvent.click(getByTestId('empty-add-instrument'));
    expect(getAllByTestId('track-header')).toHaveLength(1);
    expect(getAllByTestId('channel-strip')).toHaveLength(1);
    expect((getByTestId('track-name-input') as HTMLInputElement).value).toBe('Instrument');

    await fireEvent.click(getByTestId('undo-button'));
    expect(queryAllByTestId('track-header')).toHaveLength(0);
    await fireEvent.click(getByTestId('redo-button'));
    expect(getAllByTestId('track-header')).toHaveLength(1);

    await waitFor(async () => {
      expect((await loadProject(project.id))?.tracks.map((t) => t.kind)).toEqual(['instrument']);
    });
    expect(getByTestId('save-state').dataset.saveState).toBe('saved');
  });

  it('says so when a session route names an unknown project', async () => {
    await navigate(`#/project/${crypto.randomUUID()}`);
    const { getByTestId } = render(App);
    await waitFor(() =>
      expect(getByTestId('session-status').textContent).toContain("doesn't exist"),
    );
  });

  it('displays the cross-origin isolation state', () => {
    const { getByTestId } = render(App);
    const status = getByTestId('isolation-status');

    // happy-dom is not a cross-origin-isolated browsing context, so this
    // asserts the degraded branch renders. The isolated case is covered
    // end-to-end against the production build in e2e/app-shell.spec.ts.
    expect(status.getAttribute('data-isolated')).toBe('false');
    expect(status.getAttribute('data-cross-origin-isolated')).toBe('false');
    expect(status.textContent).toContain('crossOriginIsolated === false');
    expect(status.textContent).toContain('Cross-Origin-Embedder-Policy: require-corp');
  });

  it('prints the raw flag, not the verdict, when the two disagree', () => {
    // Flag true, SharedArrayBuffer missing — a header-rewriting proxy. The
    // banner must not label this "crossOriginIsolated === false" while its own
    // message says the flag is true.
    probe.status = describeIsolation({ crossOriginIsolated: true });

    const { getByTestId } = render(App);
    const status = getByTestId('isolation-status');

    expect(status.textContent).toContain('crossOriginIsolated === true');
    expect(status.textContent).toContain('SharedArrayBuffer is missing');
    // The verdict still drives the degraded styling and the E2E hook.
    expect(status.getAttribute('data-isolated')).toBe('false');
    expect(status.getAttribute('data-cross-origin-isolated')).toBe('true');
    expect(status.className).toContain('degraded');
  });

  it('shows no isolation banner when the transport works', () => {
    probe.status = describeIsolation({ crossOriginIsolated: true, SharedArrayBuffer });
    const { queryByTestId } = render(App);
    expect(queryByTestId('isolation-status')).toBeNull();
  });
});

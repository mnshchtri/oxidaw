import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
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

// testing-library only auto-cleans when vitest runs with `globals: true`,
// which this config doesn't. Without this, each render leaks into the next
// test's document and `getBy*` throws "found multiple elements".
afterEach(() => {
  cleanup();
  probe.status = null;
});

describe('App shell (M0 skeleton)', () => {
  it('renders the layout regions without crashing', () => {
    const { getByText } = render(App);
    expect(getByText('Oxidaw')).toBeTruthy();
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
});

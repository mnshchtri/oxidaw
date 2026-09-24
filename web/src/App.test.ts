import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import App from './App.svelte';

// testing-library only auto-cleans when vitest runs with `globals: true`,
// which this config doesn't. Without this, each render leaks into the next
// test's document and `getBy*` throws "found multiple elements".
afterEach(cleanup);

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
    expect(status.textContent).toContain('crossOriginIsolated === false');
    expect(status.textContent).toContain('Cross-Origin-Embedder-Policy: require-corp');
  });
});

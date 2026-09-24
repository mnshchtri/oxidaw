import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/svelte';
import App from './App.svelte';

describe('App shell (M0 skeleton)', () => {
  it('renders the layout regions without crashing', () => {
    const { getByText } = render(App);
    expect(getByText('Oxidaw')).toBeTruthy();
  });
});

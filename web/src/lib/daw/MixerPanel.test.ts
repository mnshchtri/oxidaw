import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import MixerPanel from './MixerPanel.svelte';
import { MIXER_CHANNELS } from '../mock-data';

afterEach(() => {
  cleanup();
});

describe('MixerPanel', () => {
  it('renders one channel strip per mock mixer channel', () => {
    const { container } = render(MixerPanel);
    expect(container.querySelectorAll('.strip')).toHaveLength(MIXER_CHANNELS.length);
  });

  it('highlights exactly the active channel(s)', () => {
    const { container } = render(MixerPanel);
    const expectedActive = MIXER_CHANNELS.filter((c) => c.active).length;
    expect(container.querySelectorAll('.strip.active')).toHaveLength(expectedActive);
  });

  it('renders every channel name', () => {
    const { getByText } = render(MixerPanel);
    for (const channel of MIXER_CHANNELS) {
      expect(getByText(channel.name)).toBeTruthy();
    }
  });
});

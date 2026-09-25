import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import MultitrackTimeline from './MultitrackTimeline.svelte';
import { TRACKS, TIMELINE_BAR_COUNT } from '../mock-data';

afterEach(() => {
  cleanup();
});

describe('MultitrackTimeline', () => {
  it('renders one row per mock track', () => {
    const { container } = render(MultitrackTimeline);
    expect(container.querySelectorAll('.track-row')).toHaveLength(TRACKS.length);
  });

  it('renders a bar-ruler tick per bar', () => {
    const { container } = render(MultitrackTimeline);
    expect(container.querySelectorAll('.tick')).toHaveLength(TIMELINE_BAR_COUNT);
  });

  it('renders each track name as a label chip', () => {
    const { getByText } = render(MultitrackTimeline);
    for (const track of TRACKS) {
      expect(getByText(track.name)).toBeTruthy();
    }
  });
});

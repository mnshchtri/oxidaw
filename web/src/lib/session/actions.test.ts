import { describe, expect, it } from 'vitest';
import { createProject, createTrack, DEFAULT_PROJECT_OPTIONS } from '../project/model';
import { formatPan, formatVolume, framesPerBeat, isAudible, snapToBeat } from './actions';

describe('isAudible', () => {
  const project = createProject(DEFAULT_PROJECT_OPTIONS);
  const [a, b] = [createTrack(project, 'audio'), createTrack(project, 'instrument')];

  it('hears everything when nothing is muted or soloed', () => {
    expect(isAudible(a, [a, b])).toBe(true);
  });

  it('silences a muted track', () => {
    expect(isAudible({ ...a, muted: true }, [a, b])).toBe(false);
  });

  it('silences non-soloed tracks while anything is soloed', () => {
    const soloB = { ...b, soloed: true };
    expect(isAudible(a, [a, soloB])).toBe(false);
    expect(isAudible(soloB, [a, soloB])).toBe(true);
  });

  it('mute wins over solo', () => {
    const both = { ...a, soloed: true, muted: true };
    expect(isAudible(both, [both, b])).toBe(false);
  });
});

describe('mixer labels', () => {
  it('formats pan', () => {
    expect(formatPan(0)).toBe('C');
    expect(formatPan(-0.4)).toBe('L40');
    expect(formatPan(1)).toBe('R100');
  });

  it('formats volume, with the bottom of the fader as silence', () => {
    expect(formatVolume(-60)).toBe('−∞ dB');
    expect(formatVolume(-6.5)).toBe('-6.5 dB');
    expect(formatVolume(3)).toBe('+3.0 dB');
  });
});

describe('beat snapping', () => {
  // 120 BPM 4/4 at 48 kHz: a beat is half a second, 24 000 frames.
  const project = createProject(DEFAULT_PROJECT_OPTIONS);

  it('measures a beat in project frames', () => {
    expect(framesPerBeat(project)).toBe(24_000);
  });

  it('snaps to the nearest beat, never below zero', () => {
    expect(snapToBeat(11_999, project)).toBe(0);
    expect(snapToBeat(12_000, project)).toBe(24_000);
    expect(snapToBeat(50_000, project)).toBe(48_000);
    expect(snapToBeat(-5, project)).toBe(0);
  });
});

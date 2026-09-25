import { describe, expect, it } from 'vitest';
import { createProject, createTrack, DEFAULT_PROJECT_OPTIONS } from '../project/model';
import { TempoMap } from '../project/tempo';
import { formatPan, formatVolume, isAudible, meterChangeAt, tempoPointAt } from './actions';
import { selection } from './selection.svelte';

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

describe('the tempo and meter entry in effect', () => {
  // 120 BPM 4/4 at 48 kHz, then 90 BPM from beat 6 and 3/4 from bar 2 (beat 8).
  const project = createProject(DEFAULT_PROJECT_OPTIONS);
  project.tempoMap.push({ beat: 6, bpm: 90 });
  project.meterMap.push({ bar: 2, numerator: 3, denominator: 4 });
  const map = TempoMap.of(project);
  const frameOf = (beat: number) => map.beatToFrame(beat, project.sampleRate);

  it('is the last entry at or before the playhead', () => {
    selection.current = null;
    expect(tempoPointAt(project, 0).bpm).toBe(120);
    expect(tempoPointAt(project, frameOf(6) - 1).bpm).toBe(120);
    expect(tempoPointAt(project, frameOf(6)).bpm).toBe(90);
    expect(meterChangeAt(project, frameOf(8) - 1).numerator).toBe(4);
    expect(meterChangeAt(project, frameOf(8)).numerator).toBe(3);
  });

  it('counts a marker as reached on its rounded frame', () => {
    // Beat 6 + 1/3 at 90 BPM: 144 000 + 10 666.67 frames, which rounds up.
    // A point there is reached at frame 154 667, not only after it.
    const odd = { ...project, tempoMap: [...project.tempoMap, { beat: 6 + 1 / 3, bpm: 100 }] };
    const frame = TempoMap.of(odd).beatToFrame(6 + 1 / 3, odd.sampleRate);
    expect(tempoPointAt(odd, frame).bpm).toBe(100);
  });

  it('is the selected marker when one is selected', () => {
    selection.current = { kind: 'tempo', beat: 0 };
    expect(tempoPointAt(project, frameOf(10)).bpm).toBe(120);
    selection.current = { kind: 'meter', bar: 0 };
    expect(meterChangeAt(project, frameOf(10)).numerator).toBe(4);
    // A selection that undo removed falls back to the playhead.
    selection.current = { kind: 'tempo', beat: 3 };
    expect(tempoPointAt(project, frameOf(10)).bpm).toBe(90);
    selection.current = null;
  });
});

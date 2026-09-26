import { describe, expect, it } from 'vitest';
import { createEffect, effectType } from '../effects/catalog';
import {
  addEffect,
  moveEffect,
  removeEffect,
  setEffectEnabled,
  setEffectParam,
  addMeterChange,
  addTempoPoint,
  addTrack,
  importClip,
  nextTakeName,
  recordTakes,
  removeClip,
  removeMeterChange,
  removeTempoPoint,
  removeTrack,
  setTempo,
  setTimeSignature,
  setTrackField,
} from './edits';
import {
  createProject,
  createTrack,
  DEFAULT_PROJECT_OPTIONS,
  validateProject,
  type Asset,
  type Clip,
} from './model';

const asset: Asset = {
  id: 'a0000000-0000-4000-8000-000000000001',
  name: 'Take',
  fileName: 'take.wav',
  mimeType: 'audio/wav',
  sizeBytes: 1000,
  sourceSampleRate: 48000,
  channels: 1,
  frames: 48000,
};
const clip: Clip = {
  id: 'c0000000-0000-4000-8000-000000000001',
  assetId: asset.id,
  startBeat: 0,
  offsetFrames: 0,
  lengthFrames: 48000,
};

function projectWithTracks(n: number) {
  const project = createProject(DEFAULT_PROJECT_OPTIONS);
  for (let i = 0; i < n; i++) addTrack(createTrack(project, 'audio')).apply(project);
  return project;
}

describe('edits', () => {
  it('addTrack reverts to the previous track list', () => {
    const project = projectWithTracks(1);
    const edit = addTrack(createTrack(project, 'instrument'));
    edit.apply(project);
    expect(project.tracks.map((t) => t.kind)).toEqual(['audio', 'instrument']);
    edit.revert(project);
    expect(project.tracks).toHaveLength(1);
  });

  it('removeTrack reinserts the track at its original position on undo', () => {
    const project = projectWithTracks(3);
    const ids = project.tracks.map((t) => t.id);
    const edit = removeTrack(project, ids[1]);
    edit.apply(project);
    expect(project.tracks.map((t) => t.id)).toEqual([ids[0], ids[2]]);
    edit.revert(project);
    expect(project.tracks.map((t) => t.id)).toEqual(ids);
  });

  it('setTrackField restores the old value and has a per-track, per-field merge key', () => {
    const project = projectWithTracks(1);
    const id = project.tracks[0].id;
    const edit = setTrackField(project, id, 'volumeDb', -12);
    edit.apply(project);
    expect(project.tracks[0].volumeDb).toBe(-12);
    edit.revert(project);
    expect(project.tracks[0].volumeDb).toBe(0);
    expect(edit.mergeKey).toBe(`track:${id}:volumeDb`);
  });

  it('track edits address tracks by id, not index', () => {
    const project = projectWithTracks(2);
    const second = project.tracks[1].id;
    const mute = setTrackField(project, second, 'muted', true);
    // Delete the first track: the second track's index changes, its id doesn't.
    removeTrack(project, project.tracks[0].id).apply(project);
    mute.apply(project);
    expect(project.tracks[0]).toMatchObject({ id: second, muted: true });
  });

  it('throws on an edit for a track that no longer exists', () => {
    const project = projectWithTracks(1);
    const edit = setTrackField(project, project.tracks[0].id, 'pan', 0.5);
    project.tracks = [];
    expect(() => edit.apply(project)).toThrow(/no track/);
  });

  it('setTimeSignature does not alias the caller’s object', () => {
    const project = projectWithTracks(0);
    const ts = { numerator: 3, denominator: 4 };
    setTimeSignature(project, 0, ts).apply(project);
    ts.numerator = 7;
    expect(project.meterMap[0]).toEqual({ bar: 0, numerator: 3, denominator: 4 });
  });

  it('tempo points are added in order, edited by position, and removed with undo', () => {
    const project = projectWithTracks(0);
    addTempoPoint({ beat: 16, bpm: 90 }).apply(project);
    addTempoPoint({ beat: 8, bpm: 100 }).apply(project);
    expect(project.tempoMap.map((t) => t.beat)).toEqual([0, 8, 16]);
    expect(validateProject(project)).toBeNull();

    const change = setTempo(project, 8, 105);
    expect(change.mergeKey).toBe('tempo:8');
    change.apply(project);
    expect(project.tempoMap[1].bpm).toBe(105);

    const remove = removeTempoPoint(project, 8);
    remove.apply(project);
    expect(project.tempoMap.map((t) => t.beat)).toEqual([0, 16]);
    remove.revert(project);
    expect(project.tempoMap[1]).toEqual({ beat: 8, bpm: 105 });
    expect(() => removeTempoPoint(project, 0)).toThrow(/first/);
  });

  it('meter changes are added in order and removed with undo', () => {
    const project = projectWithTracks(0);
    const add = addMeterChange({ bar: 4, numerator: 6, denominator: 8 });
    add.apply(project);
    expect(project.meterMap.map((m) => m.bar)).toEqual([0, 4]);
    expect(validateProject(project)).toBeNull();
    const remove = removeMeterChange(project, 4);
    remove.apply(project);
    expect(project.meterMap).toHaveLength(1);
    remove.revert(project);
    add.revert(project);
    expect(project.meterMap).toEqual([{ bar: 0, numerator: 4, denominator: 4 }]);
    expect(() => removeMeterChange(project, 0)).toThrow(/first/);
  });

  it('importClip adds the asset and clip as one undo step', () => {
    const project = projectWithTracks(1);
    const trackId = project.tracks[0].id;
    const edit = importClip(asset, trackId, clip);
    edit.apply(project);
    expect(project.assets).toHaveLength(1);
    expect(project.tracks[0].clips).toEqual([clip]);
    expect(validateProject(project)).toBeNull();
    edit.revert(project);
    expect(project.assets).toEqual([]);
    expect(project.tracks[0].clips).toEqual([]);
  });

  it('recordTakes adds every take of a recording as one undo step', () => {
    const project = projectWithTracks(2);
    const [a, b] = project.tracks.map((t) => t.id);
    const second = { ...asset, id: 'a0000000-0000-4000-8000-000000000002', name: 'Take 2' };
    const edit = recordTakes([
      { asset, trackId: a, clip },
      {
        asset: second,
        trackId: b,
        clip: { ...clip, id: 'c0000000-0000-4000-8000-000000000002', assetId: second.id },
      },
    ]);
    expect(edit.label).toBe('Record 2 takes');
    edit.apply(project);
    expect(project.assets).toHaveLength(2);
    expect(project.tracks.map((t) => t.clips.length)).toEqual([1, 1]);
    expect(validateProject(project)).toBeNull();
    edit.revert(project);
    expect(project.assets).toEqual([]);
    expect(project.tracks.every((t) => t.clips.length === 0)).toBe(true);
    expect(setTrackField(project, a, 'input', 'stereo').label).toBe('Change track input');
  });

  it('nextTakeName numbers after the highest existing take of that track', () => {
    const named = (...names: string[]) => ({ assets: names.map((name) => ({ ...asset, name })) });
    expect(nextTakeName(named(), 'Guitar')).toBe('Guitar take 1');
    expect(nextTakeName(named('Guitar take 1', 'Guitar take 4', 'Bass take 9'), 'Guitar')).toBe(
      'Guitar take 5',
    );
    expect(nextTakeName(named('Guitar take x', 'Guitar take 2.5'), 'Guitar')).toBe('Guitar take 1');
  });

  it('removeClip keeps the asset and restores the clip on undo', () => {
    const project = projectWithTracks(1);
    const trackId = project.tracks[0].id;
    importClip(asset, trackId, clip).apply(project);
    const edit = removeClip(project, trackId, clip.id);
    edit.apply(project);
    expect(project.tracks[0].clips).toEqual([]);
    expect(project.assets).toHaveLength(1);
    edit.revert(project);
    expect(project.tracks[0].clips).toEqual([clip]);
  });

  it('removeTrack restores the track with its clips', () => {
    const project = projectWithTracks(1);
    const trackId = project.tracks[0].id;
    importClip(asset, trackId, clip).apply(project);
    const edit = removeTrack(project, trackId);
    edit.apply(project);
    edit.revert(project);
    expect(project.tracks[0].clips).toEqual([clip]);
  });
});

describe('effect edits', () => {
  const eq3 = () => createEffect(effectType('eq3')!);

  it('addEffect appends to a track chain or the master, and reverts', () => {
    const project = projectWithTracks(1);
    const [a, b, m] = [eq3(), eq3(), eq3()];
    const trackId = project.tracks[0].id;
    addEffect(trackId, a).apply(project);
    const add = addEffect(trackId, b);
    add.apply(project);
    addEffect(null, m).apply(project);
    expect(project.tracks[0].effects.map((e) => e.id)).toEqual([a.id, b.id]);
    expect(project.masterEffects.map((e) => e.id)).toEqual([m.id]);
    expect(validateProject(project)).toBeNull();
    add.revert(project);
    expect(project.tracks[0].effects.map((e) => e.id)).toEqual([a.id]);
  });

  it('removeEffect puts the effect back in its chain and position', () => {
    const project = projectWithTracks(1);
    const effects = [eq3(), eq3(), eq3()];
    for (const e of effects) addEffect(project.tracks[0].id, e).apply(project);
    const edit = removeEffect(project, effects[1].id);
    edit.apply(project);
    expect(project.tracks[0].effects).toHaveLength(2);
    edit.revert(project);
    expect(project.tracks[0].effects.map((e) => e.id)).toEqual(effects.map((e) => e.id));
    expect(project.masterEffects).toEqual([]);
  });

  it('moveEffect reorders within the chain and back', () => {
    const project = projectWithTracks(0);
    const effects = [eq3(), eq3(), eq3()];
    for (const e of effects) addEffect(null, e).apply(project);
    const edit = moveEffect(project, effects[0].id, 2);
    edit.apply(project);
    expect(project.masterEffects.map((e) => e.id)).toEqual([
      effects[1].id,
      effects[2].id,
      effects[0].id,
    ]);
    edit.revert(project);
    expect(project.masterEffects.map((e) => e.id)).toEqual(effects.map((e) => e.id));
  });

  it('setEffectParam merges per effect and parameter; setEffectEnabled toggles bypass', () => {
    const project = projectWithTracks(1);
    const effect = eq3();
    addEffect(project.tracks[0].id, effect).apply(project);
    const edit = setEffectParam(project, effect.id, 'low_gain', 6);
    expect(edit.mergeKey).toBe(`fx:${effect.id}:low_gain`);
    edit.apply(project);
    expect(project.tracks[0].effects[0].params.low_gain).toBe(6);
    edit.revert(project);
    expect(project.tracks[0].effects[0].params.low_gain).toBe(0);

    const bypass = setEffectEnabled(project, effect.id, false);
    expect(bypass.label).toBe('Bypass 3-Band EQ');
    bypass.apply(project);
    expect(project.tracks[0].effects[0].enabled).toBe(false);
    bypass.revert(project);
    expect(project.tracks[0].effects[0].enabled).toBe(true);
  });
});

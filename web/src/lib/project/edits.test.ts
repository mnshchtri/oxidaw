import { describe, expect, it } from 'vitest';
import type { Edit } from './history.svelte';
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
  duplicateClips,
  MIN_CLIP_FRAMES,
  moveClips,
  nextTakeName,
  recordTakes,
  removeClips,
  renameClip,
  setClipsMuted,
  setLoop,
  splitClips,
  trimClipEnd,
  trimClipStart,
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
import { TempoMap } from './tempo';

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
  muted: false,
  lane: 0,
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

describe('loop edits', () => {
  it('set, move and clear the region, each undoable, without sharing objects', () => {
    const project = projectWithTracks(0);
    const set = setLoop(project, { loop: { startBeat: 4, endBeat: 8 } });
    set.apply(project);
    expect(project.loop).toEqual({ startBeat: 4, endBeat: 8 });
    const move = setLoop(project, { loop: { startBeat: 8, endBeat: 12 } });
    const kept = project.loop;
    move.apply(project);
    expect(kept).toEqual({ startBeat: 4, endBeat: 8 });
    move.revert(project);
    expect(project.loop).toEqual({ startBeat: 4, endBeat: 8 });
    const clear = setLoop(project, { loop: null });
    expect(clear.label).toBe('Clear loop region');
    clear.apply(project);
    expect(project.loop).toBeNull();
    clear.revert(project);
    set.revert(project);
    expect(project.loop).toBeNull();
    expect(validateProject(project)).toBeNull();
  });

  it('switches Loop and Punch, and sets a region with Loop on in one step', () => {
    const project = projectWithTracks(0);
    const punch = setLoop(project, { punchEnabled: true });
    expect(punch.label).toBe('Turn punch on');
    punch.apply(project);
    const both = setLoop(project, { loop: { startBeat: 0, endBeat: 4 }, loopEnabled: true });
    both.apply(project);
    expect(project).toMatchObject({
      loop: { startBeat: 0, endBeat: 4 },
      loopEnabled: true,
      punchEnabled: true,
    });
    both.revert(project);
    expect([project.loop, project.loopEnabled, project.punchEnabled]).toEqual([null, false, true]);
    punch.revert(project);
    expect(project.punchEnabled).toBe(false);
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

describe('clip edits', () => {
  // 120 BPM at 48 kHz: 24 000 frames per beat.
  const timingOf = (project: ReturnType<typeof createProject>) => {
    const map = TempoMap.of(project);
    return {
      beatToFrame: (beat: number) => map.beatToFrame(beat, project.sampleRate),
      frameToBeat: (frame: number) => map.frameToBeat(frame, project.sampleRate),
    };
  };
  const long: Asset = { ...asset, frames: 480_000 };

  /** Audio tracks `a` and `b`, a clip on `a` at beat 4, offset 24 000, 4 beats long. */
  function setup() {
    const project = projectWithTracks(2);
    const [a, b] = project.tracks.map((t) => t.id);
    const placed: Clip = {
      ...clip,
      assetId: long.id,
      startBeat: 4,
      offsetFrames: 24_000,
      lengthFrames: 96_000,
    };
    importClip(long, a, placed).apply(project);
    return { project, a, b, timing: timingOf(project), id: placed.id };
  }

  /** Applies, checks, reverts and checks that the project is back as it was. */
  function roundTrip(
    project: ReturnType<typeof createProject>,
    edit: Edit | null,
    check: () => void,
  ) {
    const before = JSON.stringify(project);
    expect(edit).not.toBeNull();
    edit!.apply(project);
    expect(validateProject(project)).toBeNull();
    check();
    edit!.revert(project);
    expect(JSON.stringify(project)).toBe(before);
  }

  it('moveClips moves in beats and across tracks, clamped to the start and the audio tracks', () => {
    const { project, a, b, id } = setup();
    roundTrip(project, moveClips(project, [id], -10, 5), () => {
      expect(project.tracks.find((t) => t.id === a)!.clips).toEqual([]);
      expect(project.tracks.find((t) => t.id === b)!.clips[0]).toMatchObject({ id, startBeat: 0 });
    });
    expect(moveClips(project, [id], 0, 0)).toBeNull();
  });

  it('moveClips puts the moved clip on top of its track', () => {
    const { project, a, id } = setup();
    const other = { ...clip, id: 'c0000000-0000-4000-8000-00000000000f', assetId: long.id };
    importClip(long, a, other).apply(project);
    roundTrip(project, moveClips(project, [id], 1, 0), () => {
      expect(project.tracks[0].clips.map((c) => c.id)).toEqual([other.id, id]);
    });
  });

  it('trimClipStart keeps the audio in place and stops at the asset start', () => {
    const { project, id, timing } = setup();
    roundTrip(project, trimClipStart(project, id, 5, timing), () => {
      expect(project.tracks[0].clips[0]).toMatchObject({
        startBeat: 5,
        offsetFrames: 48_000,
        lengthFrames: 72_000,
      });
    });
    roundTrip(project, trimClipStart(project, id, 0, timing), () => {
      // Offset 24 000 = one beat of audio before the clip's start.
      expect(project.tracks[0].clips[0]).toMatchObject({
        startBeat: 3,
        offsetFrames: 0,
        lengthFrames: 120_000,
      });
    });
  });

  it('trimClipEnd stops at the asset end and the minimum length', () => {
    const { project, id, timing } = setup();
    roundTrip(project, trimClipEnd(project, id, 100, timing), () => {
      expect(project.tracks[0].clips[0].lengthFrames).toBe(long.frames - 24_000);
    });
    roundTrip(project, trimClipEnd(project, id, 2, timing), () => {
      expect(project.tracks[0].clips[0].lengthFrames).toBe(MIN_CLIP_FRAMES);
    });
  });

  it('splitClips cuts on the exact frame, even after a tempo change', () => {
    const { project, id } = setup();
    addTempoPoint({ beat: 5, bpm: 90 }).apply(project);
    const timing = timingOf(project);
    const result = splitClips(project, [id], 6, timing);
    // Beat 4 → 5 at 120 BPM is 24 000 frames; 5 → 6 at 90 BPM is 32 000.
    roundTrip(project, result!.edit, () => {
      const [left, right] = project.tracks[0].clips;
      expect(left).toMatchObject({ id, startBeat: 4, offsetFrames: 24_000, lengthFrames: 56_000 });
      expect(right).toMatchObject({
        id: result!.newIds[0],
        startBeat: 6,
        offsetFrames: 80_000,
        lengthFrames: 40_000,
      });
    });
    expect(splitClips(project, [id], 4, timing)).toBeNull(); // at its start: nothing to cut
  });

  it('duplicateClips places copies right after the selection, on top', () => {
    const { project, id, timing } = setup();
    const result = duplicateClips(project, [id], timing);
    roundTrip(project, result!.edit, () => {
      expect(project.tracks[0].clips[1]).toMatchObject({ id: result!.newIds[0], startBeat: 8 });
    });
  });

  it('removeClips, renameClip and setClipsMuted undo exactly', () => {
    const { project, id } = setup();
    roundTrip(project, removeClips(project, [id]), () => {
      expect(project.tracks[0].clips).toEqual([]);
      expect(project.assets).toHaveLength(1);
    });
    roundTrip(project, renameClip(project, id, 'Solo'), () => {
      expect(project.tracks[0].clips[0].name).toBe('Solo');
    });
    // The asset's own name means "no name of its own".
    expect(renameClip(project, id, long.name)).toBeNull();
    roundTrip(project, setClipsMuted(project, [id], true), () => {
      expect(project.tracks[0].clips[0].muted).toBe(true);
    });
  });
});

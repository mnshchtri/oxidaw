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
  bringToTop,
  changeClipsGain,
  clampClipGain,
  compRange,
  copyClips,
  cutClips,
  pasteClips,
  importClip,
  moveToNewLane,
  removeClipFades,
  removeUnusedTakes,
  resetClipsGain,
  duplicateClips,
  MIN_CLIP_FRAMES,
  moveClips,
  nextTakeName,
  noteEdit,
  recordTakes,
  removeClips,
  renameClip,
  setClipFade,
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
  CLIP_LEVEL_DEFAULTS,
  createProject,
  createTrack,
  DEFAULT_PROJECT_OPTIONS,
  validateProject,
  type Asset,
  type Clip,
  type Note,
} from './model';
import { TempoMap } from './tempo';
import { visibleSpans } from '../audio/visible-spans';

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
  ...CLIP_LEVEL_DEFAULTS,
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
      { asset, trackId: a, clips: [clip] },
      {
        asset: second,
        trackId: b,
        // Two loop passes of one file.
        clips: [2, 3].map((n) => ({
          ...clip,
          id: `c0000000-0000-4000-8000-00000000000${n}`,
          assetId: second.id,
          name: `take 2.${n - 1}`,
          lane: n - 2,
        })),
      },
    ]);
    expect(edit.label).toBe('Record 2 takes');
    edit.apply(project);
    expect(project.assets).toHaveLength(2);
    expect(project.tracks.map((t) => t.clips.length)).toEqual([1, 2]);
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

  describe('copy, cut and paste (ADR-0016 §5)', () => {
    /** The setup clip on `a` (beats 4..8) and a copy of it on `b` at beat 6. */
    function two() {
      const state = setup();
      const other: Clip = {
        ...state.project.tracks[0].clips[0],
        id: 'c0000000-0000-4000-8000-000000000177',
        startBeat: 6,
        gainDb: -6,
      };
      state.project.tracks[1].clips.push(other);
      return { ...state, other: other.id };
    }
    const placement = (project: ReturnType<typeof createProject>) =>
      project.tracks.map((t) => t.clips.map((c) => [c.startBeat, c.lane, c.gainDb]));

    it('copyClips keeps each clip’s track and start after the earliest', () => {
      const { project, a, b, id, other } = two();
      const copied = copyClips(project, [other, id]);
      expect(copied.map((c) => [c.trackId, c.beat, c.clip.id])).toEqual([
        [a, 0, id],
        [b, 2, other],
      ]);
      expect(copyClips(project, [])).toEqual([]);
    });

    it('pasteClips puts copies on their own tracks, on the lowest free lane, on top', () => {
      const { project, id, other, timing } = two();
      const copied = copyClips(project, [id, other]);
      const result = pasteClips(project, copied, 10, null, timing);
      expect(result.skipped).toBe(0);
      expect(result.edit!.label).toBe('Paste clips');
      roundTrip(project, result.edit, () => {
        expect(placement(project)).toEqual([
          [
            [4, 0, 0],
            [10, 0, 0],
          ],
          [
            [6, 0, -6],
            [12, 0, -6],
          ],
        ]);
        expect(project.tracks[0].clips[1].id).toBe(result.newIds[0]);
        expect(result.newIds).not.toContain(id);
      });
      // Over the originals: the copies go to lane 1.
      roundTrip(project, pasteClips(project, copied, 5, null, timing).edit, () => {
        expect(placement(project).map((t) => t[1])).toEqual([
          [5, 1, 0],
          [7, 1, -6],
        ]);
      });
    });

    it('pasting onto a track maps the copied tracks down from it and skips the overflow', () => {
      const { project, b, id, other, timing } = two();
      const copied = copyClips(project, [id, other]);
      const result = pasteClips(project, copied, 0, b, timing);
      expect(result.skipped).toBe(1);
      roundTrip(project, result.edit, () => {
        expect(placement(project)[1]).toEqual([
          [6, 0, -6],
          [0, 0, 0],
        ]);
      });
      // A copied track that's gone loses its clips.
      removeTrack(project, project.tracks[0].id).apply(project);
      const back = pasteClips(project, copied, 0, null, timing);
      expect(back.skipped).toBe(1);
      expect(back.newIds).toHaveLength(1);
      expect(pasteClips(project, copied.slice(0, 1), 0, null, timing)).toMatchObject({
        edit: null,
        skipped: 1,
      });
    });

    it('cutClips deletes the clips as one “Cut clips” step', () => {
      const { project, id, other } = two();
      const edit = cutClips(project, [id, other]);
      expect(edit!.label).toBe('Cut clips');
      roundTrip(project, edit, () => {
        expect(project.tracks.flatMap((t) => t.clips)).toEqual([]);
      });
      expect(cutClips(project, ['nope'])).toBeNull();
    });
  });

  describe('fades and gain (ADR-0016 §1)', () => {
    /** The setup clip (96 000 frames) with fades of 10 000 in and 20 000 out. */
    function faded() {
      const state = setup();
      Object.assign(state.project.tracks[0].clips[0], {
        fadeInFrames: 10_000,
        fadeOutFrames: 20_000,
      });
      return state;
    }
    const levels = (project: ReturnType<typeof createProject>) =>
      project.tracks[0].clips.map((c) => [c.fadeInFrames, c.fadeOutFrames, c.gainDb]);

    it('setClipFade sets one fade, rounded and clamped so both fit', () => {
      const { project, id } = faded();
      roundTrip(project, setClipFade(project, id, 'in', 4_800.4), () => {
        expect(levels(project)).toEqual([[4_800, 20_000, 0]]);
      });
      roundTrip(project, setClipFade(project, id, 'in', 1e9), () => {
        expect(levels(project)).toEqual([[76_000, 20_000, 0]]);
      });
      roundTrip(project, setClipFade(project, id, 'out', -5), () => {
        expect(levels(project)).toEqual([[10_000, 0, 0]]);
      });
      expect(setClipFade(project, id, 'in', 10_000)).toBeNull(); // no change
      expect(setClipFade(project, 'nope', 'in', 1)).toBeNull();
    });

    it('removeClipFades clears both fades in one step', () => {
      const { project, id } = faded();
      roundTrip(project, removeClipFades(project, [id]), () => {
        expect(levels(project)).toEqual([[0, 0, 0]]);
      });
      removeClipFades(project, [id])!.apply(project);
      expect(removeClipFades(project, [id])).toBeNull();
    });

    it('changeClipsGain moves each clip by the same dB, clamped per clip', () => {
      const { project, a, id } = setup();
      const other: Clip = {
        ...clip,
        id: 'c0000000-0000-4000-8000-000000000199',
        assetId: long.id,
        gainDb: 10,
      };
      project.tracks.find((t) => t.id === a)!.clips.push(other);
      roundTrip(project, changeClipsGain(project, [id, other.id], 4.004), () => {
        expect(project.tracks[0].clips.map((c) => c.gainDb)).toEqual([4, 12]);
      });
      roundTrip(project, changeClipsGain(project, [id], -100), () => {
        expect(project.tracks[0].clips[0].gainDb).toBe(-60);
      });
      expect(clampClipGain(-1e9)).toBe(-60);
      expect(clampClipGain(0.126)).toBe(0.13);
      roundTrip(project, resetClipsGain(project, [other.id]), () => {
        expect(project.tracks[0].clips.map((c) => c.gainDb)).toEqual([0, 0]);
      });
      expect(resetClipsGain(project, [id])).toBeNull(); // already 0 dB
    });

    it('a trim shortens the fades to fit, the fade-out first', () => {
      const { project, id, timing } = faded();
      // Beat 4 → 5 leaves 72 000 frames: both fades still fit.
      roundTrip(project, trimClipStart(project, id, 5, timing), () => {
        expect(levels(project)).toEqual([[10_000, 20_000, 0]]);
      });
      roundTrip(project, trimClipEnd(project, id, 4.5, timing), () => {
        // 12 000 frames: the fade-in keeps 10 000, the fade-out gets the rest.
        expect(levels(project)).toEqual([[10_000, 2_000, 0]]);
      });
    });

    it('a split keeps the fade-in on the left piece and the fade-out on the right', () => {
      const { project, id, timing } = faded();
      project.tracks[0].clips[0].gainDb = -3;
      roundTrip(project, splitClips(project, [id], 6, timing)!.edit, () => {
        expect(levels(project)).toEqual([
          [10_000, 0, -3],
          [0, 20_000, -3],
        ]);
      });
      // Cut inside the fade-in: the left piece's fade shrinks to fit it.
      roundTrip(project, splitClips(project, [id], 4.25, timing)!.edit, () => {
        expect(levels(project)).toEqual([
          [6_000, 0, -3],
          [0, 20_000, -3],
        ]);
      });
    });
  });

  describe('take lanes', () => {
    const ID = (n: number) => `c0000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;

    /** Three loop passes of one file over beats 4..8 on lanes 0, 1 and 2; pass 3 plays. */
    function passes() {
      const { project, a, b, timing } = setup();
      const track = project.tracks[0];
      track.clips = [0, 1, 2].map((n) => ({
        ...clip,
        id: ID(n),
        assetId: long.id,
        startBeat: 4,
        offsetFrames: n * 96_000,
        lengthFrames: 96_000,
        name: `take 1.${n + 1}`,
        lane: n,
      }));
      return { project, a, b, timing, track };
    }

    it('moveClips changes lanes, clamped at lane 0', () => {
      const { project, a } = passes();
      roundTrip(project, moveClips(project, [ID(2)], 0, 0, 1), () => {
        expect(project.tracks[0].clips.at(-1)).toMatchObject({ id: ID(2), lane: 3 });
      });
      roundTrip(project, moveClips(project, [ID(1), ID(2)], 0, 0, -5), () => {
        const lanes = project.tracks.find((t) => t.id === a)!.clips.map((c) => c.lane);
        expect(lanes).toEqual([0, 0, 1]);
      });
    });

    it('compRange splits the lane’s take at the range and brings the middle to the top', () => {
      const { project, timing } = passes();
      // Beats 5..6 of pass 1 (lane 0).
      roundTrip(project, compRange(project, project.tracks[0].id, 0, 5, 6, timing), () => {
        const clips = project.tracks[0].clips;
        expect(clips.map((c) => [c.lane, c.startBeat, c.offsetFrames, c.lengthFrames])).toEqual([
          [0, 4, 0, 24_000], // before the range
          [0, 6, 48_000, 48_000], // after it
          [1, 4, 96_000, 96_000],
          [2, 4, 192_000, 96_000],
          [0, 5, 24_000, 24_000], // the comped piece, on top
        ]);
        expect(clips[0].id).toBe(ID(0));
        const spans = visibleSpans(
          clips.map((c) => ({
            start: timing.beatToFrame(c.startBeat),
            length: c.lengthFrames,
            muted: c.muted,
          })),
        );
        // Pass 3 plays around the comped beat; pass 1 plays inside it.
        expect(spans.map((s) => s.length)).toEqual([0, 0, 0, 2, 1]);
      });
      expect(compRange(project, project.tracks[0].id, 0, 5, 5, timing)).toBeNull();
      // A range covering the whole take moves it up uncut.
      roundTrip(project, compRange(project, project.tracks[0].id, 1, 0, 20, timing), () => {
        expect(project.tracks[0].clips.map((c) => c.id)).toEqual([ID(0), ID(2), ID(1)]);
      });
    });

    it('compRange keeps only the fades at the take’s own edges', () => {
      const { project, timing } = passes();
      Object.assign(project.tracks[0].clips[0], { fadeInFrames: 1_000, fadeOutFrames: 2_000 });
      roundTrip(project, compRange(project, project.tracks[0].id, 0, 5, 6, timing), () => {
        const pieces = project.tracks[0].clips.filter((c) => c.lane === 0);
        expect(pieces.map((c) => [c.startBeat, c.fadeInFrames, c.fadeOutFrames])).toEqual([
          [4, 1_000, 0],
          [6, 0, 2_000],
          [5, 0, 0],
        ]);
      });
    });

    it('bringToTop, moveToNewLane and removeUnusedTakes are each one undo step', () => {
      const { project, a, timing } = passes();
      roundTrip(project, bringToTop(project, [ID(0)]), () => {
        expect(project.tracks[0].clips.map((c) => c.id)).toEqual([ID(1), ID(2), ID(0)]);
      });
      expect(bringToTop(project, [ID(2)])).toBeNull(); // already on top
      roundTrip(project, moveToNewLane(project, [ID(0)]), () => {
        expect(project.tracks[0].clips[0].lane).toBe(3);
      });
      project.tracks[0].clips[0].muted = true;
      const edit = removeUnusedTakes(project, [a], timing);
      expect(edit?.label).toBe('Remove 1 unused take');
      roundTrip(project, edit, () => {
        // Pass 2 is covered by pass 3; muted pass 1 stays.
        expect(project.tracks[0].clips.map((c) => c.id)).toEqual([ID(0), ID(2)]);
      });
    });
  });
});

describe('note edits (ADR-0019 §4)', () => {
  const note = (id: string, pitch: number): Note => ({
    id,
    pitch,
    startBeat: 0,
    lengthBeats: 1,
    velocity: 0.8,
  });

  /** A project with one instrument track holding one note clip. */
  function withNotes(...notes: Note[]) {
    const project = createProject(DEFAULT_PROJECT_OPTIONS);
    addTrack(createTrack(project, 'instrument')).apply(project);
    project.tracks[0].clips.push({
      id: 'd0000000-0000-4000-8000-000000000001',
      startBeat: 0,
      offsetFrames: 0,
      lengthFrames: 24000,
      muted: false,
      lane: 0,
      ...CLIP_LEVEL_DEFAULTS,
      notes,
    });
    expect(validateProject(project)).toBeNull();
    return project;
  }

  const N = (n: number) => `e0000000-0000-4000-8000-00000000000${n}`;

  it('adds a note and undoes it', () => {
    const project = withNotes(note(N(1), 60));
    const edit = noteEdit(project, project.tracks[0].clips[0].id, 'Add note', (notes) => {
      notes.push(note(N(2), 64));
    });
    expect(edit).not.toBeNull();
    edit!.apply(project);
    expect(project.tracks[0].clips[0].notes?.map((n) => n.pitch)).toEqual([60, 64]);
    edit!.revert(project);
    expect(project.tracks[0].clips[0].notes?.map((n) => n.pitch)).toEqual([60]);
    expect(validateProject(project)).toBeNull();
  });

  it('moves and resizes a note, leaving the document valid', () => {
    const project = withNotes(note(N(1), 60), note(N(2), 64));
    const edit = noteEdit(project, project.tracks[0].clips[0].id, 'Move note', (notes) => {
      notes[1].startBeat = 2;
      notes[1].lengthBeats = 0.5;
      notes[1].velocity = 0.4;
    });
    edit!.apply(project);
    expect(project.tracks[0].clips[0].notes?.[1]).toMatchObject({
      startBeat: 2,
      lengthBeats: 0.5,
      velocity: 0.4,
    });
    edit!.revert(project);
    expect(project.tracks[0].clips[0].notes?.[1]).toMatchObject({ startBeat: 0, velocity: 0.8 });
  });

  it('deletes a note but never the last one, which would empty the clip', () => {
    const project = withNotes(note(N(1), 60), note(N(2), 64));
    const clipId = project.tracks[0].clips[0].id;
    const edit = noteEdit(project, clipId, 'Delete note', (notes) => {
      notes.splice(0, notes.length);
    });
    expect(edit).toBeNull();
    expect(project.tracks[0].clips[0].notes).toHaveLength(2);
  });

  it('is null when nothing changed, or the clip is not there', () => {
    const project = withNotes(note(N(1), 60));
    const clipId = project.tracks[0].clips[0].id;
    expect(noteEdit(project, clipId, 'Move note', (notes) => notes.reverse())).toBeNull();
    expect(
      noteEdit(project, 'no-such-clip', 'Add note', (notes) => notes.push(note(N(9), 60))),
    ).toBe(null);
  });

  it('survives the clip being deleted before the undo', () => {
    const project = withNotes(note(N(1), 60));
    const clipId = project.tracks[0].clips[0].id;
    const edit = noteEdit(project, clipId, 'Add note', (notes) => notes.push(note(N(2), 62)));
    project.tracks[0].clips = [];
    expect(() => edit!.revert(project)).not.toThrow();
  });
});

describe('note clips in the timeline (ADR-0019 §3)', () => {
  // 120 BPM at 48 kHz: 24 000 frames per beat.
  const map = (project: ReturnType<typeof createProject>) => TempoMap.of(project);
  const timingOf = (project: ReturnType<typeof createProject>) => ({
    beatToFrame: (beat: number) => map(project).beatToFrame(beat, project.sampleRate),
    frameToBeat: (frame: number) => map(project).frameToBeat(frame, project.sampleRate),
  });
  let counter = 0;
  const uid = () => `f0000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
  const note = (pitch: number, startBeat: number, lengthBeats: number): Note => ({
    id: uid(),
    pitch,
    startBeat,
    lengthBeats,
    velocity: 0.8,
  });

  /** Instrument tracks `a` and `b`, an audio track `x`; a note clip on `a` from beat 4 to 8. */
  function setup(notes: Note[] = [note(60, 4, 1), note(64, 5, 2), note(67, 6.5, 1)]) {
    const project = createProject(DEFAULT_PROJECT_OPTIONS);
    for (const kind of ['instrument', 'instrument', 'audio'] as const)
      addTrack(createTrack(project, kind)).apply(project);
    const [a, b, x] = project.tracks.map((t) => t.id);
    const id = uid();
    project.tracks[0].clips.push({
      id,
      startBeat: 4,
      offsetFrames: 0,
      lengthFrames: 96_000,
      muted: false,
      lane: 0,
      ...CLIP_LEVEL_DEFAULTS,
      notes,
    });
    expect(validateProject(project)).toBeNull();
    return { project, a, b, x, id, timing: timingOf(project) };
  }

  /** Applies the edit, checks the document is valid, undoes it and checks it is back as it was. */
  function roundTrip(project: ReturnType<typeof createProject>, edit: Edit | null): void {
    expect(edit).not.toBeNull();
    const before = JSON.stringify(project);
    edit!.apply(project);
    expect(validateProject(project)).toBeNull();
    expect(JSON.stringify(project)).not.toBe(before);
    edit!.revert(project);
    expect(JSON.stringify(project)).toBe(before);
  }

  const clipOf = (project: ReturnType<typeof createProject>, trackIndex: number, i = 0) =>
    project.tracks[trackIndex].clips[i];

  describe('move', () => {
    it('carries the notes by the same beats', () => {
      const { project, id, timing } = setup();
      const edit = moveClips(project, [id], 2, 0, 0, timing);
      roundTrip(project, edit);
      edit!.apply(project);
      expect(clipOf(project, 0).startBeat).toBe(6);
      expect(clipOf(project, 0).notes!.map((n) => n.startBeat)).toEqual([6, 7, 8.5]);
      expect(clipOf(project, 0).notes!.map((n) => n.lengthBeats)).toEqual([1, 2, 1]);
    });

    it('moves to another instrument track, but never onto an audio track', () => {
      const { project, b, id, timing } = setup();
      const edit = moveClips(project, [id], 0, 1, 0, timing);
      roundTrip(project, edit);
      edit!.apply(project);
      expect(project.tracks[0].clips).toHaveLength(0);
      expect(project.tracks[1].id).toBe(b);
      expect(project.tracks[1].clips.map((c) => c.id)).toEqual([id]);
      // Two rows down would be the audio track: clamped to the last instrument track.
      edit!.revert(project);
      const far = moveClips(project, [id], 0, 2, 0, timing)!;
      far.apply(project);
      expect(project.tracks[1].clips).toHaveLength(1);
      expect(project.tracks[2].clips).toHaveLength(0);
    });

    it('does not start before beat 0, notes included', () => {
      const { project, id, timing } = setup();
      const edit = moveClips(project, [id], -10, 0, 0, timing)!;
      edit.apply(project);
      expect(clipOf(project, 0).startBeat).toBe(0);
      expect(clipOf(project, 0).notes![0].startBeat).toBe(0);
      expect(validateProject(project)).toBeNull();
    });

    it('keeps its length in beats across a tempo change', () => {
      const { project, id } = setup();
      // 60 BPM from beat 8: a beat is 48 000 frames there.
      addTempoPoint({ beat: 8, bpm: 60 }).apply(project);
      const timing = timingOf(project);
      const before = timing.frameToBeat(timing.beatToFrame(4) + clipOf(project, 0).lengthFrames);
      expect(before).toBe(8);
      const edit = moveClips(project, [id], 4, 0, 0, timing)!;
      edit.apply(project);
      const c = clipOf(project, 0);
      expect(timing.frameToBeat(timing.beatToFrame(c.startBeat) + c.lengthFrames)).toBeCloseTo(12);
      expect(c.lengthFrames).toBe(192_000);
    });

    it('moves audio and note clips together, each among its own kind of track', () => {
      const { project, x, id, timing } = setup();
      const audioId = uid();
      importClip(asset, x, { ...clip, id: audioId, startBeat: 2 }).apply(project);
      moveClips(project, [id, audioId], 1, 0, 0, timing)!.apply(project);
      expect(clipOf(project, 0).startBeat).toBe(5);
      expect(clipOf(project, 2).startBeat).toBe(3);
      expect(clipOf(project, 2).assetId).toBe(asset.id);
      expect(validateProject(project)).toBeNull();
    });
  });

  describe('trim', () => {
    it('trimming the start crops the notes and keeps the others where they are', () => {
      const { project, id, timing } = setup();
      const edit = trimClipStart(project, id, 5.5, timing);
      roundTrip(project, edit);
      edit!.apply(project);
      const c = clipOf(project, 0);
      expect(c.startBeat).toBe(5.5);
      expect(c.lengthFrames).toBe(96_000 - 36_000);
      // The first note is gone (it ended at 5); the second now starts at 5.5.
      expect(c.notes!.map((n) => [n.pitch, n.startBeat, n.lengthBeats])).toEqual([
        [64, 5.5, 1.5],
        [67, 6.5, 1],
      ]);
    });

    it('trimming the end crops the notes', () => {
      const { project, id, timing } = setup();
      const edit = trimClipEnd(project, id, 6, timing);
      roundTrip(project, edit);
      edit!.apply(project);
      const c = clipOf(project, 0);
      expect(c.startBeat).toBe(4);
      expect(c.lengthFrames).toBe(48_000);
      expect(c.notes!.map((n) => [n.pitch, n.startBeat, n.lengthBeats])).toEqual([
        [60, 4, 1],
        [64, 5, 1],
      ]);
    });

    it('widening a clip changes only its region', () => {
      const { project, id, timing } = setup();
      const before = JSON.stringify(clipOf(project, 0).notes);
      trimClipStart(project, id, 2, timing)!.apply(project);
      trimClipEnd(project, id, 12, timing)!.apply(project);
      expect(clipOf(project, 0).startBeat).toBe(2);
      expect(clipOf(project, 0).lengthFrames).toBe(240_000);
      expect(JSON.stringify(clipOf(project, 0).notes)).toBe(before);
    });

    it('never leaves the clip without a note', () => {
      const { project, id, timing } = setup();
      // Past the last note's end: stops a sixteenth of a beat short of it.
      trimClipStart(project, id, 7.9, timing)!.apply(project);
      const c = clipOf(project, 0);
      expect(c.notes).toHaveLength(1);
      expect(c.notes![0].startBeat).toBeCloseTo(7.5 - 0.0625);
      expect(validateProject(project)).toBeNull();
    });

    it('stops short of the first note when trimming the end up to it', () => {
      const { project, id, timing } = setup();
      trimClipEnd(project, id, 3, timing)!.apply(project);
      const c = clipOf(project, 0);
      expect(c.notes).toHaveLength(1);
      expect(c.notes![0].pitch).toBe(60);
      expect(c.notes![0].lengthBeats).toBeCloseTo(0.0625);
      expect(validateProject(project)).toBeNull();
    });
  });

  describe('split', () => {
    it('splits a note that crosses the cut into two, the first keeping its id', () => {
      const { project, id, timing } = setup();
      const noteId = clipOf(project, 0).notes![1].id;
      const result = splitClips(project, [id], 6, timing)!;
      roundTrip(project, result.edit);
      result.edit.apply(project);
      const [left, right] = project.tracks[0].clips;
      expect(left.id).toBe(id);
      expect(right.id).toBe(result.newIds[0]);
      expect(left.lengthFrames).toBe(48_000);
      expect(right.startBeat).toBe(6);
      expect(right.lengthFrames).toBe(48_000);
      expect(left.notes!.map((n) => [n.pitch, n.startBeat, n.lengthBeats])).toEqual([
        [60, 4, 1],
        [64, 5, 1],
      ]);
      expect(right.notes!.map((n) => [n.pitch, n.startBeat, n.lengthBeats])).toEqual([
        [64, 6, 1],
        [67, 6.5, 1],
      ]);
      expect(left.notes![1].id).toBe(noteId);
      expect(right.notes![0].id).not.toBe(noteId);
    });

    it('does not split where a side would have no notes, or at the edges', () => {
      const { project, id, timing } = setup();
      expect(splitClips(project, [id], 4.5, timing)).not.toBeNull();
      const lonely = setup([note(60, 4, 1)]);
      expect(splitClips(lonely.project, [lonely.id], 6, lonely.timing)).toBeNull();
      expect(splitClips(project, [id], 4, timing)).toBeNull();
      expect(splitClips(project, [id], 8, timing)).toBeNull();
    });
  });

  describe('duplicate, copy and paste', () => {
    it('duplicates right after the clip, with new ids and shifted notes', () => {
      const { project, id, timing } = setup();
      const result = duplicateClips(project, [id], timing)!;
      roundTrip(project, result.edit);
      result.edit.apply(project);
      const [orig, copyClip] = project.tracks[0].clips;
      expect(copyClip.id).toBe(result.newIds[0]);
      expect(copyClip.startBeat).toBe(8);
      expect(copyClip.notes!.map((n) => n.startBeat)).toEqual([8, 9, 10.5]);
      const ids = [...orig.notes!, ...copyClip.notes!].map((n) => n.id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('pastes onto its own track, or down from a chosen instrument track', () => {
      const { project, b, id, timing } = setup();
      const copied = copyClips(project, [id]);
      const own = pasteClips(project, copied, 12, null, timing);
      roundTrip(project, own.edit);
      own.edit!.apply(project);
      expect(project.tracks[0].clips).toHaveLength(2);
      expect(project.tracks[0].clips[1].startBeat).toBe(12);
      expect(project.tracks[0].clips[1].notes!.map((n) => n.startBeat)).toEqual([12, 13, 14.5]);
      own.edit!.revert(project);

      const onto = pasteClips(project, copied, 0, b, timing);
      onto.edit!.apply(project);
      expect(project.tracks[1].clips).toHaveLength(1);
      expect(project.tracks[1].clips[0].notes![0].startBeat).toBe(0);
      expect(validateProject(project)).toBeNull();
    });

    it('skips a note clip pasted onto an audio track and counts it', () => {
      const { project, x, id, timing } = setup();
      const copied = copyClips(project, [id]);
      const result = pasteClips(project, copied, 0, x, timing);
      // The audio target doesn't take note clips, so the clip stays on its own track.
      expect(result.skipped).toBe(0);
      result.edit!.apply(project);
      expect(project.tracks[2].clips).toHaveLength(0);
      expect(project.tracks[0].clips).toHaveLength(2);
    });

    it('cuts and pastes: the cut clip returns with fresh note ids', () => {
      const { project, id, timing } = setup();
      const copied = copyClips(project, [id]);
      cutClips(project, [id])!.apply(project);
      expect(project.tracks[0].clips).toHaveLength(0);
      pasteClips(project, copied, 4, null, timing).edit!.apply(project);
      expect(project.tracks[0].clips).toHaveLength(1);
      expect(validateProject(project)).toBeNull();
    });
  });

  describe('delete and mute', () => {
    it('deletes and mutes note clips', () => {
      const { project, id } = setup();
      roundTrip(project, setClipsMuted(project, [id], true));
      roundTrip(project, removeClips(project, [id]));
    });
  });
});

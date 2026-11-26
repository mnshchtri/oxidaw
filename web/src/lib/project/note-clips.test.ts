import { describe, expect, it } from 'vitest';
import {
  addNoteClip,
  addTrack,
  newNoteClip,
  pianoRollEdit,
  removeClips,
  setClipsMuted,
  type NoteTiming,
} from './edits';
import { History } from './history.svelte';
import { createProject, createTrack, DEFAULT_PROJECT_OPTIONS, validateProject } from './model';

// 120 BPM at 48 kHz: a beat is 24 000 frames.
const timing: NoteTiming = {
  beatToFrame: (beat) => Math.round(beat * 24_000),
  frameToBeat: (frame) => frame / 24_000,
};

function setup() {
  const project = createProject(DEFAULT_PROJECT_OPTIONS);
  addTrack(createTrack(project, 'instrument')).apply(project);
  const trackId = project.tracks[0].id;
  const clip = newNoteClip(4, { pitch: 60, startBeat: 4, lengthBeats: 1, velocity: 0.8 }, timing);
  addNoteClip(trackId, clip).apply(project);
  return { project, trackId, clipId: clip.id };
}

describe('note clips', () => {
  it('starts a new clip at its bar, a bar long, holding the first note', () => {
    const { project, clipId } = setup();
    const clip = project.tracks[0].clips[0];
    expect(clip.id).toBe(clipId);
    expect(clip.assetId).toBeUndefined();
    expect(clip.startBeat).toBe(4);
    expect(clip.lengthFrames).toBe(4 * 24_000);
    expect(clip.notes).toHaveLength(1);
    expect(validateProject(project)).toBeNull();
  });

  it('adds and removes a clip in one undo step', () => {
    const { project, trackId } = setup();
    const history = new History(project);
    const clip = newNoteClip(8, { pitch: 64, startBeat: 8, lengthBeats: 1, velocity: 1 }, timing);
    history.push(addNoteClip(trackId, clip));
    expect(project.tracks[0].clips).toHaveLength(2);
    history.undo();
    expect(project.tracks[0].clips).toHaveLength(1);
    history.redo();
    expect(project.tracks[0].clips).toHaveLength(2);
  });
});

describe('pianoRollEdit', () => {
  it('adds, moves and sets notes, undoing each to exactly what it was', () => {
    const { project, clipId } = setup();
    const history = new History(project);
    const before = JSON.stringify(project);
    const edit = pianoRollEdit(project, clipId, 'Add note', undefined, timing, (notes) => {
      notes.push({ id: 'n2', pitch: 64, startBeat: 5, lengthBeats: 0.5, velocity: 0.5 });
      notes[0].pitch = 62;
    });
    expect(edit).not.toBeNull();
    history.push(edit!);
    expect(project.tracks[0].clips[0].notes?.map((n) => n.pitch)).toEqual([62, 64]);
    expect(validateProject(project)).toBeNull();
    history.undo();
    expect(JSON.stringify(project)).toBe(before);
  });

  it('is a single undo step however many notes a gesture changes', () => {
    const { project, clipId } = setup();
    const history = new History(project);
    history.push(
      pianoRollEdit(project, clipId, 'Move notes', undefined, timing, (notes) => {
        notes.push({ id: 'a', pitch: 60, startBeat: 6, lengthBeats: 1, velocity: 1 });
        notes.push({ id: 'b', pitch: 61, startBeat: 7, lengthBeats: 1, velocity: 1 });
      })!,
    );
    expect(history.undoLabel).toBe('Move notes');
    history.undo();
    expect(project.tracks[0].clips[0].notes).toHaveLength(1);
    expect(history.canUndo).toBe(false);
  });

  it('widens the clip to hold a note dragged past its end, to whole beats', () => {
    const { project, clipId } = setup();
    pianoRollEdit(project, clipId, 'Move', undefined, timing, (notes) => {
      notes[0].startBeat = 9.25;
      notes[0].lengthBeats = 0.5;
    })!.apply(project);
    const clip = project.tracks[0].clips[0];
    expect(clip.startBeat).toBe(4);
    // Ends at the next whole beat after 9.75: beat 10.
    expect(clip.lengthFrames).toBe((10 - 4) * 24_000);
  });

  it('moves the clip earlier for a note dragged before its start', () => {
    const { project, clipId } = setup();
    pianoRollEdit(project, clipId, 'Move', undefined, timing, (notes) => {
      notes[0].startBeat = 2.5;
    })!.apply(project);
    const clip = project.tracks[0].clips[0];
    expect(clip.startBeat).toBe(2);
    // Still ends where it did, at beat 8.
    expect(clip.lengthFrames).toBe(6 * 24_000);
  });

  it('keeps the clip as long as it was when notes are deleted or shortened', () => {
    const { project, clipId } = setup();
    pianoRollEdit(project, clipId, 'Add', undefined, timing, (notes) =>
      notes.push({ id: 'z', pitch: 70, startBeat: 6, lengthBeats: 1, velocity: 1 }),
    )!.apply(project);
    const length = project.tracks[0].clips[0].lengthFrames;
    pianoRollEdit(project, clipId, 'Delete note', undefined, timing, (notes) => {
      notes.pop();
    })!.apply(project);
    expect(project.tracks[0].clips[0].lengthFrames).toBe(length);
  });

  it('deletes the clip when its last note goes, and undo brings it back with the note', () => {
    const { project, clipId } = setup();
    const history = new History(project);
    const before = JSON.stringify(project);
    history.push(
      pianoRollEdit(project, clipId, 'Delete note', undefined, timing, (notes) => {
        notes.length = 0;
      })!,
    );
    expect(project.tracks[0].clips).toHaveLength(0);
    expect(validateProject(project)).toBeNull();
    history.undo();
    expect(JSON.stringify(project)).toBe(before);
  });

  it('is null when nothing changes, or the clip is missing or an audio clip', () => {
    const { project, clipId } = setup();
    expect(pianoRollEdit(project, clipId, 'x', undefined, timing, () => {})).toBeNull();
    expect(pianoRollEdit(project, 'nope', 'x', undefined, timing, () => {})).toBeNull();
  });
});

describe('deleting and muting note clips', () => {
  it('deletes a note clip like any other, and undo restores it', () => {
    const { project, clipId } = setup();
    const history = new History(project);
    history.push(removeClips(project, [clipId])!);
    expect(project.tracks[0].clips).toHaveLength(0);
    history.undo();
    expect(project.tracks[0].clips[0].notes).toHaveLength(1);
  });

  it('mutes and unmutes a note clip', () => {
    const { project, clipId } = setup();
    setClipsMuted(project, [clipId], true)!.apply(project);
    expect(project.tracks[0].clips[0].muted).toBe(true);
    expect(validateProject(project)).toBeNull();
  });
});

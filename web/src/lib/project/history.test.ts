import { describe, expect, it } from 'vitest';
import { History } from './history.svelte';
import { setTempo, renameProject } from './edits';
import { createProject, DEFAULT_PROJECT_OPTIONS } from './model';

function setup() {
  const project = createProject(DEFAULT_PROJECT_OPTIONS);
  let clock = 0;
  let changes = 0;
  const history = new History(
    project,
    () => changes++,
    () => clock,
  );
  return {
    project,
    history,
    advance: (ms: number) => (clock += ms),
    changes: () => changes,
  };
}

describe('History', () => {
  it('applies, undoes, and redoes an edit', () => {
    const { project, history } = setup();
    history.push(renameProject(project, 'A'));
    expect(project.name).toBe('A');
    expect(history.undoLabel).toBe('Rename project');

    history.undo();
    expect(project.name).toBe('Untitled project');
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(true);

    history.redo();
    expect(project.name).toBe('A');
    expect(history.canRedo).toBe(false);
  });

  it('a new edit clears the redo stack', () => {
    const { project, history } = setup();
    history.push(renameProject(project, 'A'));
    history.undo();
    history.push(renameProject(project, 'B'));
    expect(history.canRedo).toBe(false);
  });

  it('merges same-key edits within the window into one undo step', () => {
    const { project, history, advance } = setup();
    for (const bpm of [121, 122, 123]) {
      history.push(setTempo(project, 0, bpm));
      advance(200);
    }
    expect(project.tempoMap[0].bpm).toBe(123);
    history.undo();
    expect(project.tempoMap[0].bpm).toBe(120);
    expect(history.canUndo).toBe(false);
  });

  it('does not merge edits further apart than the window', () => {
    const { project, history, advance } = setup();
    history.push(setTempo(project, 0, 121));
    advance(1500);
    history.push(setTempo(project, 0, 122));
    history.undo();
    expect(project.tempoMap[0].bpm).toBe(121);
  });

  it('does not merge into a redone edit', () => {
    const { project, history } = setup();
    history.push(setTempo(project, 0, 121));
    history.undo();
    history.redo();
    history.push(setTempo(project, 0, 130));
    history.undo();
    expect(project.tempoMap[0].bpm).toBe(121);
  });

  it('reports every change', () => {
    const { project, history, changes } = setup();
    history.push(renameProject(project, 'A'));
    history.undo();
    history.redo();
    expect(changes()).toBe(3);
  });
});

import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createProject, createTrack, DEFAULT_PROJECT_OPTIONS } from './model';
import { deleteProject, listProjects, loadProject, saveProject } from './storage';

// fake-indexeddb is an in-memory IndexedDB, shared across the tests in this
// file, so each test uses fresh project ids and checks only its own.

describe('project storage', () => {
  it('round-trips a project', async () => {
    const project = createProject({ ...DEFAULT_PROJECT_OPTIONS, name: 'Round trip' });
    project.tracks.push(createTrack(project, 'drumMachine'));
    await saveProject(project);
    expect(await loadProject(project.id)).toEqual(project);
  });

  it('returns null for a missing project', async () => {
    expect(await loadProject(crypto.randomUUID())).toBeNull();
  });

  it('lists summaries, most recently edited first', async () => {
    const older = createProject({ ...DEFAULT_PROJECT_OPTIONS, name: 'Older' }, 1_000);
    const newer = createProject({ ...DEFAULT_PROJECT_OPTIONS, name: 'Newer' }, 2_000);
    newer.tracks.push(createTrack(newer, 'audio'));
    await saveProject(older);
    await saveProject(newer);

    const mine = (await listProjects()).filter((s) => [older.id, newer.id].includes(s.id));
    expect(mine).toEqual([
      { id: newer.id, name: 'Newer', updatedAtMs: 2_000, trackCount: 1 },
      { id: older.id, name: 'Older', updatedAtMs: 1_000, trackCount: 0 },
    ]);
  });

  it('refuses to save an invalid project', async () => {
    const project = createProject(DEFAULT_PROJECT_OPTIONS);
    project.tempoMap[0].bpm = 5;
    await expect(saveProject(project)).rejects.toThrow(/tempo/);
    expect(await loadProject(project.id)).toBeNull();
  });

  it('deletes a project', async () => {
    const project = createProject(DEFAULT_PROJECT_OPTIONS);
    await saveProject(project);
    await deleteProject(project.id);
    expect(await loadProject(project.id)).toBeNull();
  });
});

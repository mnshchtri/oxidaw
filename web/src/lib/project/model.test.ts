import { describe, expect, it } from 'vitest';
// `?raw` imports the file as a string (Vite), so the test parses the same
// bytes the Rust tests load.
import fixtureJson from '../../../../crates/oxidaw-project/tests/fixtures/project-v2.json?raw';
import fixtureV1Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v1.json?raw';
import {
  createProject,
  createTrack,
  DEFAULT_PROJECT_OPTIONS,
  migrateProject,
  pruneUnusedAssets,
  SCHEMA_VERSION,
  secondsPerBar,
  TRACK_COLORS,
  validateName,
  validateProject,
  type Project,
} from './model';

function fixture(): Project {
  return JSON.parse(fixtureJson) as Project;
}

describe('schema v2 golden fixture (shared with crates/oxidaw-project)', () => {
  it('is valid', () => {
    expect(validateProject(fixture())).toBeNull();
  });

  it('has the fields the TypeScript model expects', () => {
    const p = fixture();
    expect(p.tracks.map((t) => t.kind)).toEqual(['audio', 'instrument', 'drumMachine']);
    expect(p.timeSignature).toEqual({ numerator: 4, denominator: 4 });
    expect(p.tracks[1].volumeDb).toBe(-6.5);
    expect(p.assets[0]).toMatchObject({ channels: 2, frames: 160000, sourceSampleRate: 44100 });
    expect(p.tracks[0].clips[0]).toMatchObject({
      assetId: p.assets[0].id,
      startFrame: 96000,
      offsetFrames: 4800,
      lengthFrames: 144000,
    });
  });
});

describe('migrateProject', () => {
  it('upgrades the v1 fixture to a valid current document', () => {
    const p = migrateProject(JSON.parse(fixtureV1Json)) as Project;
    expect(p.schemaVersion).toBe(SCHEMA_VERSION);
    expect(p.assets).toEqual([]);
    expect(p.tracks.every((t) => t.clips.length === 0)).toBe(true);
    expect(validateProject(p)).toBeNull();
  });

  it('leaves a current document alone', () => {
    const p = fixture();
    expect(migrateProject(p)).toBe(p);
  });
});

describe('validateProject', () => {
  const cases: [string, (p: Project) => void][] = [
    ['newer schema', (p) => (p.schemaVersion = 3)],
    ['empty name', (p) => (p.name = '   ')],
    ['tempo too low', (p) => (p.tempoBpm = 19)],
    ['tempo NaN', (p) => (p.tempoBpm = Number.NaN)],
    ['denominator not a power of two', (p) => (p.timeSignature.denominator = 3)],
    ['numerator zero', (p) => (p.timeSignature.numerator = 0)],
    ['sample rate too low', (p) => (p.sampleRate = 4000)],
    ['updated before created', (p) => (p.updatedAtMs = p.createdAtMs - 1)],
    ['duplicate track id', (p) => (p.tracks[1].id = p.tracks[0].id)],
    ['bad color', (p) => (p.tracks[0].color = 'red')],
    ['volume too high', (p) => (p.tracks[0].volumeDb = 7)],
    ['pan out of range', (p) => (p.tracks[0].pan = -1.5)],
    ['asset with 3 channels', (p) => (p.assets[0].channels = 3)],
    ['empty asset', (p) => (p.assets[0].frames = 0)],
    ['id shared by asset and track', (p) => (p.assets[0].id = p.tracks[0].id)],
    ['clip of a missing asset', (p) => (p.tracks[0].clips[0].assetId = p.tracks[1].id)],
    ['zero-length clip', (p) => (p.tracks[0].clips[0].lengthFrames = 0)],
    ['clip past the asset end', (p) => (p.tracks[0].clips[0].offsetFrames = 16_001)],
    ['fractional clip start', (p) => (p.tracks[0].clips[0].startFrame = 0.5)],
    ['clip on an instrument track', (p) => p.tracks[1].clips.push(p.tracks[0].clips.pop()!)],
  ];

  it.each(cases)('rejects %s', (_label, corrupt) => {
    const p = fixture();
    corrupt(p);
    expect(validateProject(p)).not.toBeNull();
  });
});

describe('validateName', () => {
  it('counts code points, not UTF-16 units (matches Rust chars().count())', () => {
    // Each emoji is 2 UTF-16 units but 1 char.
    expect(validateName('name', '🎵'.repeat(100))).toBeNull();
    expect(validateName('name', '🎵'.repeat(101))).not.toBeNull();
  });
});

describe('createProject / createTrack', () => {
  it('creates a valid empty project', () => {
    const p = createProject({ ...DEFAULT_PROJECT_OPTIONS, name: '  Demo  ' }, 1000);
    expect(p.name).toBe('Demo');
    expect(p.tracks).toEqual([]);
    expect(p.createdAtMs).toBe(1000);
    expect(validateProject(p)).toBeNull();
  });

  it('numbers same-kind tracks and cycles colors', () => {
    const p = createProject(DEFAULT_PROJECT_OPTIONS);
    for (let i = 0; i < TRACK_COLORS.length + 1; i++) p.tracks.push(createTrack(p, 'audio'));
    expect(p.tracks[0].name).toBe('Audio');
    expect(p.tracks[1].name).toBe('Audio 2');
    expect(p.tracks.at(-1)!.color).toBe(TRACK_COLORS[0]);
    expect(createTrack(p, 'drumMachine').name).toBe('Drums');
    expect(validateProject(p)).toBeNull();
  });
});

describe('secondsPerBar', () => {
  it('treats tempo as quarter notes per minute', () => {
    expect(secondsPerBar({ tempoBpm: 120, timeSignature: { numerator: 4, denominator: 4 } })).toBe(
      2,
    );
    expect(secondsPerBar({ tempoBpm: 120, timeSignature: { numerator: 6, denominator: 8 } })).toBe(
      1.5,
    );
  });
});

describe('pruneUnusedAssets', () => {
  it('keeps assets a clip uses', () => {
    const p = fixture();
    expect(pruneUnusedAssets(p)).toBe(false);
    expect(p.assets).toHaveLength(1);
  });

  it('drops assets no clip uses', () => {
    const p = fixture();
    p.tracks[0].clips = [];
    expect(pruneUnusedAssets(p)).toBe(true);
    expect(p.assets).toEqual([]);
    expect(validateProject(p)).toBeNull();
  });
});

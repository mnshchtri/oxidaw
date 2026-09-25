import { describe, expect, it } from 'vitest';
// `?raw` imports the file as a string (Vite), so the test parses the same
// bytes the Rust tests load.
import fixtureJson from '../../../../crates/oxidaw-project/tests/fixtures/project-v3.json?raw';
import fixtureV2Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v2.json?raw';
import fixtureV1Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v1.json?raw';
import {
  createProject,
  createTrack,
  DEFAULT_PROJECT_OPTIONS,
  migrateProject,
  pruneUnusedAssets,
  SCHEMA_VERSION,
  TRACK_COLORS,
  validateName,
  validateProject,
  type Project,
} from './model';

function fixture(): Project {
  return JSON.parse(fixtureJson) as Project;
}

describe('schema v3 golden fixture (shared with crates/oxidaw-project)', () => {
  it('is valid', () => {
    expect(validateProject(fixture())).toBeNull();
  });

  it('has the fields the TypeScript model expects', () => {
    const p = fixture();
    expect(p.tracks.map((t) => t.kind)).toEqual(['audio', 'instrument', 'drumMachine']);
    expect(p.tempoMap).toEqual([
      { beat: 0, bpm: 120 },
      { beat: 32, bpm: 90 },
    ]);
    expect(p.meterMap[1]).toEqual({ bar: 12, numerator: 6, denominator: 8 });
    expect(p.tracks[1].volumeDb).toBe(-6.5);
    expect(p.assets[0]).toMatchObject({ channels: 2, frames: 160000, sourceSampleRate: 44100 });
    expect(p.tracks[0].clips[0]).toMatchObject({
      assetId: p.assets[0].id,
      startBeat: 4,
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

  it('upgrades the v2 fixture: one-entry maps, clip starts in beats', () => {
    const p = migrateProject(JSON.parse(fixtureV2Json)) as Project;
    expect(p.schemaVersion).toBe(SCHEMA_VERSION);
    expect(p).not.toHaveProperty('tempoBpm');
    expect(p).not.toHaveProperty('timeSignature');
    expect(p.tempoMap).toEqual([{ beat: 0, bpm: 120 }]);
    expect(p.meterMap).toEqual([{ bar: 0, numerator: 4, denominator: 4 }]);
    // startFrame 96 000 at 120 BPM and 48 kHz: 2 s, beat 4.
    expect(p.tracks[0].clips[0]).not.toHaveProperty('startFrame');
    expect(p.tracks[0].clips[0].startBeat).toBe(4);
    expect(validateProject(p)).toBeNull();
  });

  it('leaves a current document alone', () => {
    const p = fixture();
    expect(migrateProject(p)).toBe(p);
  });
});

describe('validateProject', () => {
  const cases: [string, (p: Project) => void][] = [
    ['newer schema', (p) => (p.schemaVersion = 4)],
    ['empty name', (p) => (p.name = '   ')],
    ['tempo too low', (p) => (p.tempoMap[0].bpm = 19)],
    ['tempo NaN', (p) => (p.tempoMap[1].bpm = Number.NaN)],
    ['tempo map not from beat 0', (p) => (p.tempoMap[0].beat = 1)],
    ['tempo points out of order', (p) => (p.tempoMap[1].beat = 0)],
    ['tempo point at infinity', (p) => (p.tempoMap[1].beat = Infinity)],
    ['empty tempo map', (p) => (p.tempoMap = [])],
    ['denominator not a power of two', (p) => (p.meterMap[0].denominator = 3)],
    ['numerator zero', (p) => (p.meterMap[1].numerator = 0)],
    ['meter map not from bar 0', (p) => (p.meterMap[0].bar = 1)],
    ['meter changes out of order', (p) => (p.meterMap[1].bar = 0)],
    ['fractional meter bar', (p) => (p.meterMap[1].bar = 12.5)],
    ['empty meter map', (p) => (p.meterMap = [])],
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
    ['negative clip start', (p) => (p.tracks[0].clips[0].startBeat = -1)],
    ['NaN clip start', (p) => (p.tracks[0].clips[0].startBeat = Number.NaN)],
    ['fractional clip length', (p) => (p.tracks[0].clips[0].lengthFrames = 0.5)],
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

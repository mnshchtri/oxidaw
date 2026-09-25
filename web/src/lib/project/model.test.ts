import { describe, expect, it } from 'vitest';
// `?raw` imports the file as a string (Vite), so the test parses the same
// bytes the Rust tests load.
import fixtureJson from '../../../../crates/oxidaw-project/tests/fixtures/project-v1.json?raw';
import {
  createProject,
  createTrack,
  DEFAULT_PROJECT_OPTIONS,
  secondsPerBar,
  TRACK_COLORS,
  validateName,
  validateProject,
  type Project,
} from './model';

function fixture(): Project {
  return JSON.parse(fixtureJson) as Project;
}

describe('schema v1 golden fixture (shared with crates/oxidaw-project)', () => {
  it('is valid', () => {
    expect(validateProject(fixture())).toBeNull();
  });

  it('has the fields the TypeScript model expects', () => {
    const p = fixture();
    expect(p.tracks.map((t) => t.kind)).toEqual(['audio', 'instrument', 'drumMachine']);
    expect(p.timeSignature).toEqual({ numerator: 4, denominator: 4 });
    expect(p.tracks[1].volumeDb).toBe(-6.5);
  });
});

describe('validateProject', () => {
  const cases: [string, (p: Project) => void][] = [
    ['newer schema', (p) => (p.schemaVersion = 2)],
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

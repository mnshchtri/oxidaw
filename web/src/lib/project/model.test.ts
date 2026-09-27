import { describe, expect, it } from 'vitest';
// `?raw` imports the file as a string (Vite), so the test parses the same
// bytes the Rust tests load.
import fixtureJson from '../../../../crates/oxidaw-project/tests/fixtures/project-v9.json?raw';
import fixtureV8Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v8.json?raw';
import fixtureV7Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v7.json?raw';
import fixtureV6Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v6.json?raw';
import fixtureV5Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v5.json?raw';
import fixtureV4Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v4.json?raw';
import fixtureV3Json from '../../../../crates/oxidaw-project/tests/fixtures/project-v3.json?raw';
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

describe('schema v9 golden fixture (shared with crates/oxidaw-project)', () => {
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
      name: 'Chorus',
      muted: false,
    });
    expect(p.tracks[0].clips[1].name).toBeUndefined();
    expect(p.tracks[0].clips[1].muted).toBe(true);
    expect(p.tracks[0].clips.map((c) => c.lane)).toEqual([0, 2]);
    expect(p.tracks[0].clips.map((c) => [c.fadeInFrames, c.fadeOutFrames, c.gainDb])).toEqual([
      [4800, 9600, -3.5],
      [0, 0, 6],
    ]);
    expect(p.loop).toEqual({ startBeat: 8, endBeat: 24 });
    expect([p.loopEnabled, p.punchEnabled]).toEqual([true, false]);
    expect(p.tracks[0].effects.map((e) => [e.type, e.enabled])).toEqual([
      ['eq3', true],
      ['parametric_eq', false],
    ]);
    expect(p.tracks[0].effects[0].params.mid_gain).toBe(-4.5);
    expect(p.tracks[1].effects).toEqual([]);
    expect(p.masterEffects[0].params).toEqual({ high_gain: 1.5, output: -1 });
    expect(p.tracks.map((t) => [t.input, t.monitor])).toEqual([
      ['in2', true],
      ['stereo', false],
      ['in1', false],
    ]);
  });

  it('has notes on the MIDI tracks, and no asset on those clips (ADR-0019)', () => {
    const p = fixture();
    const [audio, instrument, drums] = p.tracks;
    expect(audio.clips.every((c) => c.assetId !== undefined && c.notes === undefined)).toBe(true);
    for (const track of [instrument, drums]) {
      expect(track.clips).toHaveLength(1);
      const [clip] = track.clips;
      expect(clip.assetId).toBeUndefined();
      expect(clip.notes?.length).toBeGreaterThan(0);
      expect([clip.offsetFrames, clip.fadeInFrames, clip.fadeOutFrames]).toEqual([0, 0, 0]);
    }
    const riff = instrument.clips[0];
    expect(riff.name).toBe('Chorus riff');
    expect(riff.notes?.map((n) => n.pitch)).toEqual([60, 64, 67, 72]);
    expect(riff.notes?.map((n) => n.startBeat)).toEqual([4, 5, 6, 7]);
    expect(riff.notes?.map((n) => n.velocity)).toEqual([0.9, 0.7, 0.8, 1]);
    expect(riff.notes?.every((n) => n.lengthBeats === 1)).toBe(true);
    // The drum machine holds a note clip too, which is the shape the step
    // sequencer of 7c will write; its name is absent.
    expect(drums.clips[0].name).toBeUndefined();
    expect(drums.clips[0].notes?.[2].pitch).toBe(38);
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

  it('upgrades the v3 fixture to empty chains', () => {
    const p = migrateProject(JSON.parse(fixtureV3Json)) as Project;
    expect(p.schemaVersion).toBe(SCHEMA_VERSION);
    expect(p.masterEffects).toEqual([]);
    expect(p.tracks.every((t) => t.effects.length === 0)).toBe(true);
    expect(validateProject(p)).toBeNull();
  });

  it('upgrades the v4 fixture to input 1, unmonitored', () => {
    const p = migrateProject(JSON.parse(fixtureV4Json)) as Project;
    expect(p.schemaVersion).toBe(SCHEMA_VERSION);
    expect(p.tracks.every((t) => t.input === 'in1' && !t.monitor)).toBe(true);
    expect(validateProject(p)).toBeNull();
  });

  it('upgrades the v5 fixture to unmuted, unnamed clips', () => {
    const p = migrateProject(JSON.parse(fixtureV5Json)) as Project;
    expect(p.schemaVersion).toBe(SCHEMA_VERSION);
    expect(p.tracks[0].clips[0].muted).toBe(false);
    expect('name' in p.tracks[0].clips[0]).toBe(false);
    expect(validateProject(p)).toBeNull();
  });

  it('upgrades the v6 fixture to no loop region and clips on lane 0', () => {
    const p = migrateProject(JSON.parse(fixtureV6Json)) as Project;
    expect(p.schemaVersion).toBe(SCHEMA_VERSION);
    expect([p.loop, p.loopEnabled, p.punchEnabled]).toEqual([null, false, false]);
    expect(p.tracks[0].clips.every((c) => c.lane === 0)).toBe(true);
    expect(validateProject(p)).toBeNull();
  });

  it('upgrades the v7 fixture to clips without fades at 0 dB', () => {
    const p = migrateProject(JSON.parse(fixtureV7Json)) as Project;
    expect(p.schemaVersion).toBe(SCHEMA_VERSION);
    expect(p.tracks[0].clips.map((c) => [c.fadeInFrames, c.fadeOutFrames, c.gainDb])).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(p.tracks[0].clips[1].lane).toBe(2);
    expect(validateProject(p)).toBeNull();
  });

  it('upgrades the v8 fixture to clips without notes (ADR-0019)', () => {
    const p = migrateProject(JSON.parse(fixtureV8Json)) as Project;
    expect(p.schemaVersion).toBe(SCHEMA_VERSION);
    // Every v8 clip is an audio clip, and `notes` is absent rather than empty,
    // so migrating doesn't grow the document.
    expect(p.tracks.flatMap((t) => t.clips).every((c) => c.assetId !== undefined)).toBe(true);
    expect(p.tracks.flatMap((t) => t.clips).every((c) => c.notes === undefined)).toBe(true);
    expect(JSON.stringify(p)).not.toContain('notes');
    expect(validateProject(p)).toBeNull();
  });

  it('leaves a current document alone, apart from filling in missing effect params', () => {
    const p = fixture();
    expect(migrateProject(p)).toBe(p);
    const master = p.masterEffects[0].params;
    expect(master.high_gain).toBe(1.5);
    expect(master.low_freq).toBe(120);
    expect(Object.keys(master)).toHaveLength(8);
    expect(p.tracks[0].effects[1].params.band4_shape).toBe(3);
    expect(validateProject(p)).toBeNull();
  });
});

describe('validateProject', () => {
  const cases: [string, (p: Project) => void][] = [
    ['newer schema', (p) => (p.schemaVersion = 10)],
    ['fade longer than the clip', (p) => (p.tracks[0].clips[0].fadeInFrames = 144_001)],
    [
      'fades overlapping',
      (p) => Object.assign(p.tracks[0].clips[0], { fadeInFrames: 100_000, fadeOutFrames: 44_001 }),
    ],
    ['fractional fade', (p) => (p.tracks[0].clips[0].fadeOutFrames = 0.5)],
    ['negative fade', (p) => (p.tracks[0].clips[0].fadeInFrames = -1)],
    ['clip gain too high', (p) => (p.tracks[0].clips[0].gainDb = 12.5)],
    ['clip gain NaN', (p) => (p.tracks[0].clips[0].gainDb = Number.NaN)],
    ['empty loop region', (p) => (p.loop = { startBeat: 8, endBeat: 8 })],
    ['backwards loop region', (p) => (p.loop = { startBeat: 8, endBeat: 4 })],
    ['loop region before the start', (p) => (p.loop = { startBeat: -1, endBeat: 4 })],
    ['loop region to NaN', (p) => (p.loop = { startBeat: 0, endBeat: Number.NaN })],
    ['non-boolean loopEnabled', (p) => ((p as { loopEnabled: unknown }).loopEnabled = 1)],
    ['fractional lane', (p) => (p.tracks[0].clips[0].lane = 0.5)],
    ['negative lane', (p) => (p.tracks[0].clips[0].lane = -1)],
    ['blank clip name', (p) => (p.tracks[0].clips[0].name = ' ')],
    ['non-boolean clip mute', (p) => ((p.tracks[0].clips[0] as { muted: unknown }).muted = 0)],
    ['unknown track input', (p) => ((p.tracks[0] as { input: string }).input = 'in3')],
    ['inherited track input', (p) => ((p.tracks[0] as { input: string }).input = 'toString')],
    ['non-boolean monitor', (p) => ((p.tracks[0] as { monitor: unknown }).monitor = 1)],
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
    ['audio clip on an instrument track', (p) => p.tracks[1].clips.push(p.tracks[0].clips.pop()!)],
    ['note clip on an audio track', (p) => p.tracks[0].clips.push(p.tracks[1].clips[0])],
    ['audio clip on a drum machine', (p) => p.tracks[2].clips.push(p.tracks[0].clips.pop()!)],
    ['note start negative', (p) => (p.tracks[1].clips[0].notes![0].startBeat = -1)],
    ['note start NaN', (p) => (p.tracks[1].clips[0].notes![0].startBeat = Number.NaN)],
    ['note length zero', (p) => (p.tracks[1].clips[0].notes![0].lengthBeats = 0)],
    ['note length NaN', (p) => (p.tracks[1].clips[0].notes![0].lengthBeats = Number.NaN)],
    ['note length negative', (p) => (p.tracks[1].clips[0].notes![0].lengthBeats = -1)],
    ['note pitch fractional', (p) => (p.tracks[1].clips[0].notes![0].pitch = 60.5)],
    ['note pitch above 127', (p) => (p.tracks[1].clips[0].notes![0].pitch = 128)],
    ['note pitch negative', (p) => (p.tracks[1].clips[0].notes![0].pitch = -1)],
    ['note velocity too high', (p) => (p.tracks[1].clips[0].notes![0].velocity = 1.001)],
    ['note velocity negative', (p) => (p.tracks[1].clips[0].notes![0].velocity = -0.001)],
    ['note velocity NaN', (p) => (p.tracks[1].clips[0].notes![0].velocity = Number.NaN)],
    [
      'note id shared with a clip',
      (p) => (p.tracks[1].clips[0].notes![0].id = p.tracks[0].clips[0].id),
    ],
    [
      'note id repeated in one clip',
      (p) => (p.tracks[1].clips[0].notes![1].id = p.tracks[1].clips[0].notes![0].id),
    ],
    [
      'note id shared across two MIDI tracks',
      (p) => (p.tracks[2].clips[0].notes![0].id = p.tracks[1].clips[0].notes![0].id),
    ],
    ['note clip with an asset too', (p) => (p.tracks[1].clips[0].assetId = p.assets[0].id)],
    ['note clip with no notes', (p) => (p.tracks[1].clips[0].notes = [])],
    ['audio clip with no asset', (p) => (p.tracks[0].clips[0].assetId = undefined)],
    ['unknown effect type', (p) => (p.masterEffects[0].type = 'flanger')],
    ['unknown effect param', (p) => (p.masterEffects[0].params.wobble = 0)],
    ['effect param out of range', (p) => (p.tracks[0].effects[0].params.low_gain = 25)],
    ['NaN effect param', (p) => (p.tracks[0].effects[0].params.mid_q = Number.NaN)],
    ['fractional choice', (p) => (p.tracks[0].effects[1].params.band1_shape = 1.5)],
    ['effect id shared with a track', (p) => (p.masterEffects[0].id = p.tracks[0].id)],
    [
      'too many effects',
      (p) =>
        (p.masterEffects = Array.from({ length: 9 }, (_, i) => ({
          ...p.masterEffects[0],
          id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        }))),
    ],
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

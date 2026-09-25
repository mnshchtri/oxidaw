// Temporary UI-shell mock data (M0 visual shell only — see docs/MILESTONES.md).
// Every export here is fake, static-ish flavor data with no engine behind it.
// It gets replaced incrementally as real state lands:
//   - Tracks/clips/waveform peaks -> M2 (engine core: tracks, mixer, minimal
//     read-only timeline view) once real decoded-audio peaks exist (ADR-0004).
//   - Mixer channels/EQ values -> M3 (DSP effects + parameter descriptor system)
//     once channels carry real gain/pan/effect-chain state.
//   - Spectral analyzer content -> M2/M3 once the telemetry ring (ADR-0002)
//     feeds real FFT data instead of animated mock curves.
//   - Transport timecode -> M1/M2 once a real transport clock exists.

/** Deterministic PRNG (mulberry32) so waveform shapes are stable across renders. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic mock waveform envelope for a clip, `seed`-keyed. Stands in
 * for decoded-audio peaks until M2 wires up the real symphonia decode path
 * (ADR-0005) and swaps this generator out.
 */
export function generateWaveformPeaks(seed: number, count: number): number[] {
  const rand = mulberry32(seed);
  const peaks: number[] = [];
  let level = 0.25 + rand() * 0.2;
  for (let i = 0; i < count; i++) {
    level += (rand() - 0.5) * 0.35;
    level = Math.min(1, Math.max(0.06, level));
    // Occasional transient spike so lanes don't look like uniform noise.
    const spike = rand() > 0.94 ? rand() * 0.25 : 0;
    peaks.push(Math.min(1, level + spike));
  }
  return peaks;
}

/** Accent colors reused consistently between the timeline and the mixer. */
export const ACCENTS = {
  drums: '#ff4f9a',
  bass: '#4f8cff',
  synth: '#2fd9c4',
  vocals: '#ffb020',
  neutral: '#7d8598',
  active: '#4ade80',
} as const;

export interface Clip {
  id: string;
  name: string;
  /** 1-based bar the clip starts on. */
  startBar: number;
  lengthBars: number;
  /** Seed for the deterministic mock waveform generator. */
  seed: number;
}

export interface Track {
  id: string;
  number: number;
  name: string;
  color: string;
  muted: boolean;
  soloed: boolean;
  clips: Clip[];
}

export const TIMELINE_BAR_COUNT = 24;
/** Fractional bar position of the mock playhead. */
export const PLAYHEAD_BAR = 9.4;

export const TRACKS: Track[] = [
  {
    id: 'trk-drums',
    number: 1,
    name: 'Drums',
    color: ACCENTS.drums,
    muted: false,
    soloed: false,
    clips: [
      { id: 'clip-1a', name: 'Booming Drops', startBar: 1, lengthBars: 7, seed: 101 },
      { id: 'clip-1b', name: 'Popcorn Drops', startBar: 11, lengthBars: 6, seed: 102 },
    ],
  },
  {
    id: 'trk-bass',
    number: 2,
    name: 'Bass',
    color: ACCENTS.bass,
    muted: false,
    soloed: false,
    clips: [{ id: 'clip-2a', name: 'Bass Sub Drops', startBar: 1, lengthBars: 16, seed: 203 }],
  },
  {
    id: 'trk-synth-a',
    number: 3,
    name: 'Synth A',
    color: ACCENTS.synth,
    muted: false,
    soloed: false,
    clips: [
      { id: 'clip-3a', name: 'Diamond Finger DJ', startBar: 2, lengthBars: 8, seed: 304 },
      { id: 'clip-3b', name: 'Euphoric Chips', startBar: 13, lengthBars: 7, seed: 305 },
    ],
  },
  {
    id: 'trk-synth-b',
    number: 4,
    name: 'Synth B',
    color: ACCENTS.synth,
    muted: false,
    soloed: false,
    clips: [
      { id: 'clip-4a', name: 'Autumn Ripple Bit', startBar: 1, lengthBars: 11, seed: 406 },
      { id: 'clip-4b', name: 'Bioluminescent Chips', startBar: 15, lengthBars: 8, seed: 407 },
    ],
  },
  {
    id: 'trk-vocals-a',
    number: 5,
    name: 'Vocals A',
    color: ACCENTS.vocals,
    muted: false,
    soloed: false,
    clips: [{ id: 'clip-5a', name: 'Wildly Sax Drops', startBar: 4, lengthBars: 10, seed: 508 }],
  },
  {
    id: 'trk-vocals-b',
    number: 6,
    name: 'Vocals B',
    color: ACCENTS.vocals,
    muted: true,
    soloed: false,
    clips: [{ id: 'clip-6a', name: 'Velvet Sub Pulse', startBar: 8, lengthBars: 9, seed: 609 }],
  },
];

export interface EqBand {
  label: string;
  value: number;
}

export interface MixerChannel {
  id: string;
  name: string;
  color: string;
  /** The one highlighted/selected strip, per the reference design. */
  active: boolean;
  insert: string;
  eq: EqBand[];
  /** 0-100 fader position. */
  fader: number;
  db: string;
  muted: boolean;
  soloed: boolean;
}

function eqFor(seed: number): EqBand[] {
  const rand = mulberry32(seed);
  const labels = ['LOW', 'LO-MID', 'HI-MID', 'HIGH'];
  return labels.map((label) => ({
    label,
    value: Math.round((rand() - 0.5) * 24),
  }));
}

export const MIXER_CHANNELS: MixerChannel[] = [
  {
    id: 'ch-1',
    name: 'Chan01',
    color: ACCENTS.drums,
    active: false,
    insert: 'Insert',
    eq: eqFor(11),
    fader: 68,
    db: '-4.2 dB',
    muted: false,
    soloed: false,
  },
  {
    id: 'ch-2',
    name: 'Chan02',
    color: ACCENTS.bass,
    active: false,
    insert: 'Insert',
    eq: eqFor(22),
    fader: 74,
    db: '-2.8 dB',
    muted: false,
    soloed: false,
  },
  {
    id: 'ch-3',
    name: 'Chan03',
    color: ACCENTS.synth,
    active: false,
    insert: 'Insert',
    eq: eqFor(33),
    fader: 60,
    db: '-6.1 dB',
    muted: false,
    soloed: false,
  },
  {
    id: 'ch-4',
    name: 'Chan04',
    color: ACCENTS.synth,
    active: false,
    insert: 'Insert',
    eq: eqFor(44),
    fader: 55,
    db: '-7.4 dB',
    muted: false,
    soloed: false,
  },
  {
    id: 'ch-5',
    name: 'Chan05',
    color: ACCENTS.neutral,
    active: false,
    insert: 'Insert',
    eq: eqFor(55),
    fader: 50,
    db: '-8.9 dB',
    muted: false,
    soloed: false,
  },
  {
    id: 'ch-6',
    name: 'Chan06',
    color: ACCENTS.neutral,
    active: false,
    insert: 'Insert',
    eq: eqFor(66),
    fader: 47,
    db: '-9.6 dB',
    muted: true,
    soloed: false,
  },
  {
    id: 'ch-7',
    name: 'Chan07',
    color: ACCENTS.neutral,
    active: false,
    insert: 'Insert',
    eq: eqFor(77),
    fader: 52,
    db: '-8.1 dB',
    muted: false,
    soloed: false,
  },
  {
    id: 'ch-vocals',
    name: 'Vocals',
    color: ACCENTS.vocals,
    active: true,
    insert: 'Vocal Chain',
    eq: eqFor(88),
    fader: 82,
    db: '-1.5 dB',
    muted: false,
    soloed: true,
  },
];

export interface FileTreeNode {
  id: string;
  name: string;
  kind: 'folder' | 'file';
  children?: FileTreeNode[];
}

function synthLeadPresets(): FileTreeNode[] {
  return Array.from({ length: 10 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return { id: `synth-lead-${n}`, name: `Synth_Lead_Preset_${n}.wav`, kind: 'file' as const };
  });
}

export const SOUND_LIBRARY: FileTreeNode[] = [
  {
    id: 'packs',
    name: 'Packs',
    kind: 'folder',
    children: [
      { id: 'packs-808-1', name: '808_Kicks.wav', kind: 'file' },
      { id: 'packs-808-2', name: '808_Kicks_Alt.wav', kind: 'file' },
      { id: 'packs-clap', name: 'Clap_Snap_01.wav', kind: 'file' },
      { id: 'packs-hat', name: 'Hats_Rolled_02.wav', kind: 'file' },
    ],
  },
  {
    id: 'instruments',
    name: 'Instruments',
    kind: 'folder',
    children: [
      { id: 'instr-pad', name: 'Analog_Pad.wav', kind: 'file' },
      { id: 'instr-rhodes', name: 'Warm_Rhodes.wav', kind: 'file' },
      { id: 'instr-pluck', name: 'Glass_Pluck.wav', kind: 'file' },
    ],
  },
  {
    id: 'effects',
    name: 'Effects',
    kind: 'folder',
    children: [
      { id: 'fx-ir-hall', name: 'Reverb_IR_Hall.wav', kind: 'file' },
      { id: 'fx-tape-delay', name: 'Delay_Tape.wav', kind: 'file' },
    ],
  },
  {
    id: 'sample',
    name: 'Sample',
    kind: 'folder',
    children: [
      {
        id: 'sample-effects',
        name: 'Effects',
        kind: 'folder',
        children: [
          { id: 'sample-fx-riser', name: 'Riser_FX_01.wav', kind: 'file' },
          { id: 'sample-fx-impact', name: 'Impact_Hit.wav', kind: 'file' },
        ],
      },
      { id: 'sample-808-1', name: '808_Kicks.wav', kind: 'file' },
      { id: 'sample-808-2', name: '808_Kicks_Var.wav', kind: 'file' },
      ...synthLeadPresets(),
    ],
  },
];

export const SPECTRAL_FREQ_LABELS = [
  '25',
  '50',
  '100',
  '250',
  '500',
  '1k',
  '2k',
  '5k',
  '10k',
  '20k',
];

export const SPECTRAL_DB_LABELS = [0, -10, -20, -30, -40, -50, -60];

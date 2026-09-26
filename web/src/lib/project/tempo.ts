// Musical ↔ absolute time through a project's tempo and meter maps
// (docs/adr/0010-tempo-map.md). The TypeScript mirror of
// crates/oxidaw-project/src/tempo.rs: the shared expressions are evaluated
// in the same order so both place a clip on the same frame, and
// tempo.test.ts checks the same vectors (tests/fixtures/tempo-vectors.json)
// the Rust tests do. Snapping, grid segments, the click grid and the
// count-in length are page-only extras.
//
// Positions are quarter-note beats from the start of the song; tempo is
// quarter-note BPM and holds as a step until the next point.

import type { MeterChange, Project, TempoPoint } from './model';

/** Slack for floating-point error when flooring to a bar or beat (same as Rust). */
const EPSILON_BEATS = 1e-9;

interface TempoSegment {
  beat: number;
  seconds: number;
  secondsPerBeat: number;
}

interface MeterSegment {
  bar: number;
  beat: number;
  /** Quarter notes per bar: `numerator × 4 / denominator`. */
  barBeats: number;
  /** Quarter notes per grid beat (the denominator's note): `4 / denominator`. */
  gridBeats: number;
  numerator: number;
}

/** A position as the transport shows it; all fields 0-based. */
export interface BarBeat {
  bar: number;
  /** Grid beat within the bar, counted in the signature's denominator note. */
  beat: number;
  /** How far into that beat, `0 ≤ fraction < 1`. */
  fraction: number;
}

/**
 * One stretch of the engine's click grid (ADR-0014 §1): clicks every
 * `framesPerClick` from `startFrame`, the first being click
 * `firstClickInBar` of its bar (0 is the accent).
 */
export interface ClickSegment {
  startFrame: number;
  clicksPerBar: number;
  firstClickInBar: number;
  framesPerClick: number;
}

/** A stretch of the timeline where both tempo and time signature are constant (for drawing the grid). */
export interface GridSegment {
  startBeat: number;
  /** `Infinity` for the last segment. */
  endBeat: number;
  startSeconds: number;
  secondsPerBeat: number;
  /** Beat of the first bar line at or before `startBeat`, so the grid's phase can be set. */
  barLineBeat: number;
  barBeats: number;
  gridBeats: number;
}

export class TempoMap {
  private readonly tempo: TempoSegment[] = [];
  private readonly meter: MeterSegment[] = [];

  /** Expects maps that pass `validateProject`: non-empty, from 0, strictly increasing. */
  constructor(tempoMap: readonly TempoPoint[], meterMap: readonly MeterChange[]) {
    for (const point of tempoMap) {
      const prev = this.tempo.at(-1);
      const seconds = prev ? prev.seconds + (point.beat - prev.beat) * prev.secondsPerBeat : 0;
      this.tempo.push({ beat: point.beat, seconds, secondsPerBeat: 60 / point.bpm });
    }
    for (const change of meterMap) {
      const prev = this.meter.at(-1);
      const beat = prev ? prev.beat + (change.bar - prev.bar) * prev.barBeats : 0;
      this.meter.push({
        bar: change.bar,
        beat,
        barBeats: (change.numerator * 4) / change.denominator,
        gridBeats: 4 / change.denominator,
        numerator: change.numerator,
      });
    }
  }

  static of(project: Pick<Project, 'tempoMap' | 'meterMap'>): TempoMap {
    return new TempoMap(project.tempoMap, project.meterMap);
  }

  beatToSeconds(beat: number): number {
    const seg = this.tempo[lastAtOrBefore(this.tempo, (s) => s.beat <= beat)];
    return seg.seconds + (beat - seg.beat) * seg.secondsPerBeat;
  }

  secondsToBeat(seconds: number): number {
    const seg = this.tempo[lastAtOrBefore(this.tempo, (s) => s.seconds <= seconds)];
    return seg.beat + (seconds - seg.seconds) / seg.secondsPerBeat;
  }

  /** The nearest frame at `sampleRate`; negative positions clamp to 0. */
  beatToFrame(beat: number, sampleRate: number): number {
    return Math.max(0, Math.round(this.beatToSeconds(beat) * sampleRate));
  }

  /**
   * The tempo map as the engine's tempo table wants it (ADR-0011 §3): one
   * `{startFrame, secondsPerBeat}` per tempo point, starts rounded the way
   * `beatToFrame` rounds a clip's. Points past the u32 frame range can't be
   * represented and are left out.
   */
  engineSegments(sampleRate: number): { startFrame: number; secondsPerBeat: number }[] {
    return this.tempo
      .map((segment) => ({
        startFrame: Math.max(0, Math.round(segment.seconds * sampleRate)),
        secondsPerBeat: segment.secondsPerBeat,
      }))
      .filter((segment) => segment.startFrame <= 0xffff_ffff);
  }

  frameToBeat(frame: number, sampleRate: number): number {
    return this.secondsToBeat(frame / sampleRate);
  }

  /** The beat at which `bar` (0-based) starts. */
  barToBeat(bar: number): number {
    const seg = this.meter[lastAtOrBefore(this.meter, (s) => s.bar <= bar)];
    return seg.beat + (bar - seg.bar) * seg.barBeats;
  }

  /** `beat` as bar, grid beat and fraction. Positions before the start read as the start. */
  barBeat(beat: number): BarBeat {
    const b = Math.max(0, beat);
    const seg = this.meter[lastAtOrBefore(this.meter, (s) => s.beat <= b + EPSILON_BEATS)];
    const bars = Math.max(0, Math.floor((b - seg.beat) / seg.barBeats + EPSILON_BEATS));
    const intoBar = Math.max(0, b - (seg.beat + bars * seg.barBeats));
    const grid = Math.max(
      0,
      Math.min(Math.floor(intoBar / seg.gridBeats + EPSILON_BEATS), seg.numerator - 1),
    );
    const fraction = Math.min(Math.max(intoBar / seg.gridBeats - grid, 0), 1 - Number.EPSILON);
    return { bar: seg.bar + bars, beat: grid, fraction };
  }

  /** The grid beat (the signature's denominator note) nearest to `beat`, never before 0. */
  snapBeat(beat: number): number {
    const b = Math.max(0, beat);
    const seg = this.meter[lastAtOrBefore(this.meter, (s) => s.beat <= b)];
    // Bar lines — and so the next segment's start — fall on this grid, so
    // rounding can't land past a signature change onto a non-grid point.
    return seg.beat + Math.round((b - seg.beat) / seg.gridBeats) * seg.gridBeats;
  }

  /** The first bar that starts at or after `beat` (a bar exactly at `beat` counts). */
  barAtOrAfter(beat: number): number {
    const { bar, beat: grid, fraction } = this.barBeat(beat);
    return grid === 0 && fraction < EPSILON_BEATS ? bar : bar + 1;
  }

  /** Segments of constant tempo and meter covering `[0, ∞)`, for drawing the grid. */
  gridSegments(): GridSegment[] {
    const starts = [
      ...new Set([...this.tempo.map((t) => t.beat), ...this.meter.map((m) => m.beat)]),
    ];
    starts.sort((a, b) => a - b);
    return starts.map((startBeat, i) => {
      const tempo = this.tempo[lastAtOrBefore(this.tempo, (s) => s.beat <= startBeat)];
      const meter = this.meter[lastAtOrBefore(this.meter, (s) => s.beat <= startBeat)];
      const barsIn = Math.floor((startBeat - meter.beat) / meter.barBeats + EPSILON_BEATS);
      return {
        startBeat,
        endBeat: starts[i + 1] ?? Infinity,
        startSeconds: this.beatToSeconds(startBeat),
        secondsPerBeat: tempo.secondsPerBeat,
        barLineBeat: meter.beat + barsIn * meter.barBeats,
        barBeats: meter.barBeats,
        gridBeats: meter.gridBeats,
      };
    });
  }

  /**
   * The click grid the engine's metronome plays (ADR-0014 §1): one click
   * per grid beat, one segment per grid segment, starting at its first
   * click. A segment shorter than a grid beat holds no click and is left
   * out, as are segments past the u32 frame range; the caller truncates to
   * the table's capacity.
   */
  clickSegments(sampleRate: number): ClickSegment[] {
    const clicks: ClickSegment[] = [];
    for (const segment of this.gridSegments()) {
      const clicksPerBar = Math.round(segment.barBeats / segment.gridBeats);
      // The first click at or after the segment's start, counted from its bar line.
      // `max` also turns the -0 that `ceil` gives just below 0 into 0.
      const index = Math.max(
        0,
        Math.ceil((segment.startBeat - segment.barLineBeat) / segment.gridBeats - EPSILON_BEATS),
      );
      const beat = segment.barLineBeat + index * segment.gridBeats;
      if (beat >= segment.endBeat - EPSILON_BEATS) continue;
      const startFrame = this.beatToFrame(beat, sampleRate);
      if (startFrame > 0xffff_ffff) break;
      clicks.push({
        startFrame,
        clicksPerBar,
        firstClickInBar: index % clicksPerBar,
        framesPerClick: segment.secondsPerBeat * segment.gridBeats * sampleRate,
      });
    }
    return clicks;
  }

  /** Frames in one bar of the meter at `beat`, at the tempo there: the count-in's length (ADR-0014 §2). */
  countInFrames(beat: number, sampleRate: number): number {
    const b = Math.max(0, beat);
    const tempo = this.tempo[lastAtOrBefore(this.tempo, (s) => s.beat <= b + EPSILON_BEATS)];
    const meter = this.meter[lastAtOrBefore(this.meter, (s) => s.beat <= b + EPSILON_BEATS)];
    return Math.round(meter.barBeats * tempo.secondsPerBeat * sampleRate);
  }
}

/**
 * The first `count` click frames at or after `from` on a click grid, placed
 * as the engine places them (`start + round(n × framesPerClick)`, each
 * segment ending where the next starts). Fewer if the grid runs out.
 */
export function clickFrames(
  segments: readonly ClickSegment[],
  from: number,
  count: number,
): number[] {
  const frames: number[] = [];
  segments.forEach((segment, i) => {
    const end = segments[i + 1]?.startFrame ?? Infinity;
    let n = Math.max(0, Math.ceil((from - segment.startFrame) / segment.framesPerClick) - 1);
    while (frames.length < count) {
      const frame = segment.startFrame + Math.round(n * segment.framesPerClick);
      if (frame >= end) break;
      if (frame >= from) frames.push(frame);
      n++;
    }
  });
  return frames;
}

/**
 * Index of the last element for which `atOrBefore` holds, or 0 if none
 * does. `atOrBefore` must hold for a prefix of `items` (they're sorted), so
 * this is a binary search — the same as Rust's `partition_point`.
 */
function lastAtOrBefore<T>(items: readonly T[], atOrBefore: (item: T) => boolean): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (atOrBefore(items[mid])) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - 1);
}

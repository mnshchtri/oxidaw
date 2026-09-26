import { describe, expect, it } from 'vitest';
import {
  clampParam,
  createEffect,
  EFFECT_TYPES,
  effectType,
  fillDefaults,
  formatParam,
  memoryLength,
  paramToPosition,
  parseParam,
  positionToParam,
  validateChain,
  type EffectInstance,
  type ParamType,
} from './catalog';

const param = (id: string): ParamType => {
  for (const type of EFFECT_TYPES) {
    const found = type.params.find((p) => p.id === id);
    if (found) return found;
  }
  throw new Error(id);
};

// crates/oxidaw-dsp/tests/catalog.rs checks this copy against the one the
// Rust crates read: both must equal what the descriptors generate.
describe('effect catalog', () => {
  it('lists the effect types with unique ids and type ids', () => {
    expect(EFFECT_TYPES.map((t) => [t.id, t.typeId])).toEqual([
      ['eq3', 1],
      ['parametric_eq', 2],
      ['compressor', 3],
      ['limiter', 4],
      ['gate', 5],
      ['delay', 6],
      ['chorus', 7],
      ['reverb', 8],
      ['distortion', 9],
    ]);
    expect(effectType('parametric_eq')!.params[0].options).toContain('Bell');
    expect(memoryLength(effectType('eq3')!, 48_000)).toBe(0);
    // The limiter's lookahead: five 1.5 ms lines.
    expect(memoryLength(effectType('limiter')!, 48_000)).toBe(5 * 72);
  });

  it('memoryLength matches MemorySpec::len (lines × ceil(seconds × rate))', () => {
    const type = { ...effectType('eq3')!, memory: { lines: 2, seconds: 0.5 } };
    expect(memoryLength(type, 48_000)).toBe(48_000);
    expect(memoryLength(type, 44_100.5)).toBe(2 * 22_051);
  });

  it('createEffect fills every parameter at its default and validates', () => {
    const effect = createEffect(effectType('eq3')!);
    expect(Object.keys(effect.params)).toHaveLength(8);
    expect(effect.params.mid_q).toBe(0.7);
    expect(validateChain('x', [effect], new Set())).toBeNull();
  });

  it('validateChain mirrors Rust', () => {
    const effect = createEffect(effectType('parametric_eq')!);
    expect(validateChain('x', [effect, effect], new Set())).toMatch(/duplicate/);
    expect(validateChain('x', [{ ...effect, params: { band1_shape: 6 } }], new Set())).toMatch(
      /outside/,
    );
    expect(validateChain('x', [{ ...effect, params: { band1_shape: 0.5 } }], new Set())).toMatch(
      /whole/,
    );
    expect(validateChain('x', [{ ...effect, type: 'nope' }], new Set())).toMatch(/unknown type/);
  });

  it('fillDefaults adds only missing parameters', () => {
    const chain: EffectInstance[] = [
      { id: 'a', type: 'eq3', enabled: true, params: { low_gain: 3 } },
    ];
    fillDefaults(chain);
    expect(chain[0].params.low_gain).toBe(3);
    expect(chain[0].params.high_freq).toBe(8000);
  });
});

describe('parameter mapping', () => {
  it('log sliders are even per octave and round-trip', () => {
    const freq = param('band1_freq'); // 20 Hz .. 20 kHz
    expect(paramToPosition(freq, 20)).toBe(0);
    expect(paramToPosition(freq, 20_000)).toBe(1);
    // 632 Hz is the geometric middle of 20 Hz and 20 kHz.
    expect(positionToParam(freq, 0.5)).toBeCloseTo(Math.sqrt(20 * 20_000), 6);
    expect(positionToParam(freq, paramToPosition(freq, 1234))).toBeCloseTo(1234, 6);
  });

  it('linear sliders map evenly; out-of-range positions clamp', () => {
    const gain = param('low_gain');
    expect(positionToParam(gain, 0.5)).toBe(0);
    expect(positionToParam(gain, 2)).toBe(24);
    expect(paramToPosition(gain, -100)).toBe(0);
  });

  it('clampParam clamps, rounds choices and replaces NaN with the default', () => {
    expect(clampParam(param('band1_shape'), 1.6)).toBe(2);
    expect(clampParam(param('low_gain'), NaN)).toBe(0);
    expect(clampParam(param('low_gain'), 100)).toBe(24);
  });

  it('formats values in their unit', () => {
    expect(formatParam(param('low_gain'), -6)).toBe('-6.0 dB');
    expect(formatParam(param('mid_freq'), 1200)).toBe('1.20 kHz');
    expect(formatParam(param('mid_freq'), 250)).toBe('250 Hz');
    expect(formatParam(param('mid_q'), 0.7)).toBe('0.70');
    expect(formatParam(param('band1_shape'), 1)).toBe('Bell');
    expect(formatParam(param('ratio'), 4)).toBe('4.0:1');
    expect(formatParam(param('sync'), 7)).toBe('1/8.');
    expect(formatParam(param('attack'), 0.05)).toBe('0.05 ms');
    expect(formatParam(param('attack'), 2.5)).toBe('2.5 ms');
    expect(formatParam(param('release'), 150)).toBe('150 ms');
    expect(formatParam(param('release'), 2000)).toBe('2.00 s');
  });

  it('parses typed values, with units and a k suffix', () => {
    const freq = param('mid_freq');
    expect(parseParam(freq, '1.5k')).toBe(1500);
    expect(parseParam(freq, '2.5 kHz')).toBe(2500);
    expect(parseParam(freq, '440 Hz')).toBe(440);
    expect(parseParam(freq, '1e9')).toBe(10_000);
    expect(parseParam(freq, '5')).toBe(100);
    expect(parseParam(freq, 'loud')).toBeNull();
    expect(parseParam(param('low_gain'), '-3.5 dB')).toBe(-3.5);
    expect(parseParam(param('low_gain'), '99')).toBe(24);
  });
});

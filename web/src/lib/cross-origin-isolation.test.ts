import { describe, expect, it } from 'vitest';
import {
  COEP_HEADER,
  COEP_VALUE,
  COOP_HEADER,
  COOP_VALUE,
  describeIsolation,
} from './cross-origin-isolation';

describe('describeIsolation', () => {
  it('reports isolated when crossOriginIsolated and SharedArrayBuffer are both present', () => {
    const status = describeIsolation({
      crossOriginIsolated: true,
      SharedArrayBuffer: function SharedArrayBuffer() {},
    });

    expect(status.isolated).toBe(true);
    expect(status.sharedArrayBuffer).toBe(true);
    expect(status.message).toContain('Cross-origin isolated');
  });

  it('is not isolated when the flag is true but SharedArrayBuffer is missing', () => {
    const status = describeIsolation({ crossOriginIsolated: true });

    expect(status.isolated).toBe(false);
    expect(status.sharedArrayBuffer).toBe(false);
    expect(status.message).toContain('SharedArrayBuffer is missing');
  });

  it('names both required headers when the page is not isolated', () => {
    const status = describeIsolation({ crossOriginIsolated: false });

    expect(status.isolated).toBe(false);
    expect(status.message).toContain(`${COOP_HEADER}: ${COOP_VALUE}`);
    expect(status.message).toContain(`${COEP_HEADER}: ${COEP_VALUE}`);
  });

  it('treats a missing crossOriginIsolated flag as not isolated', () => {
    expect(describeIsolation({}).isolated).toBe(false);
  });

  it('does not report isolation from a truthy non-boolean flag', () => {
    const status = describeIsolation({
      crossOriginIsolated: 1 as unknown as boolean,
      SharedArrayBuffer: function SharedArrayBuffer() {},
    });

    expect(status.isolated).toBe(false);
  });
});

describe('required header constants', () => {
  it('match ADR-0002 / ARCHITECTURE.md §11', () => {
    expect(COOP_HEADER).toBe('Cross-Origin-Opener-Policy');
    expect(COOP_VALUE).toBe('same-origin');
    expect(COEP_HEADER).toBe('Cross-Origin-Embedder-Policy');
    expect(COEP_VALUE).toBe('require-corp');
  });
});

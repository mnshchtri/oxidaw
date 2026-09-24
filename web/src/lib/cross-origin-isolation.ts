// Cross-origin isolation probe (ADR-0002, ARCHITECTURE.md §11).
//
// `SharedArrayBuffer` — the primary UI <-> audio-thread transport — is only
// exposed to a page served with COOP `same-origin` + COEP `require-corp`. The
// dev server and `vite preview` set those headers (see vite.config.ts); the
// production deployment sets them at the server/ingress (see deploy/). This
// module is the single place that reads the resulting browser state, so both
// the UI and the tests agree on what "isolated" means.

/** COOP header name/value required for isolation. */
export const COOP_HEADER = 'Cross-Origin-Opener-Policy';
export const COOP_VALUE = 'same-origin';

/** COEP header name/value required for isolation. */
export const COEP_HEADER = 'Cross-Origin-Embedder-Policy';
export const COEP_VALUE = 'require-corp';

/** The subset of the global scope this probe reads, so tests can supply a fake. */
export interface IsolationScope {
  crossOriginIsolated?: boolean;
  SharedArrayBuffer?: unknown;
}

export interface IsolationStatus {
  /**
   * `self.crossOriginIsolated`, reported verbatim. This is what the browser
   * claims; it is not on its own enough to use the transport — see `usable`.
   */
  crossOriginIsolated: boolean;
  /** Whether the `SharedArrayBuffer` constructor is actually exposed. */
  sharedArrayBuffer: boolean;
  /**
   * The combined verdict: the flag is set *and* the constructor is there, so
   * the ring-buffer transport will actually work. Deliberately not named
   * `isolated` — it is not the browser flag, and conflating the two produced a
   * banner that contradicted itself in the mismatch case.
   */
  usable: boolean;
  /** Message for the UI. */
  message: string;
}

/**
 * Describe the cross-origin isolation state of `scope`.
 *
 * The transport is reported usable only when `crossOriginIsolated` is `true`
 * *and* `SharedArrayBuffer` is exposed: browsers gate the constructor on the
 * same headers, so a mismatch means something upstream (proxy, CDN, embedding
 * context) stripped or rewrote them, and we would rather say so than let the
 * ring-buffer transport fail later at M1.
 */
export function describeIsolation(scope: IsolationScope): IsolationStatus {
  const crossOriginIsolated = scope.crossOriginIsolated === true;
  const sharedArrayBuffer = typeof scope.SharedArrayBuffer === 'function';

  if (crossOriginIsolated && sharedArrayBuffer) {
    return {
      crossOriginIsolated: true,
      sharedArrayBuffer: true,
      usable: true,
      message: 'Cross-origin isolated — SharedArrayBuffer transport available.',
    };
  }

  if (crossOriginIsolated) {
    return {
      crossOriginIsolated: true,
      sharedArrayBuffer: false,
      usable: false,
      message:
        'crossOriginIsolated is true but SharedArrayBuffer is missing — this browser or ' +
        'environment does not expose it. Falling back to the MessagePort transport (ADR-0002).',
    };
  }

  return {
    crossOriginIsolated: false,
    sharedArrayBuffer,
    usable: false,
    message:
      `Not cross-origin isolated. Serve this page with "${COOP_HEADER}: ${COOP_VALUE}" and ` +
      `"${COEP_HEADER}: ${COEP_VALUE}". Until then the MessagePort fallback applies: ` +
      'reduced automation precision (ADR-0002).',
  };
}

/** Describe the real page. */
export function currentIsolationStatus(): IsolationStatus {
  return describeIsolation(globalThis as IsolationScope);
}

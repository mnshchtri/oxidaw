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
  /** `self.crossOriginIsolated` — the authoritative signal. */
  isolated: boolean;
  /** Whether the `SharedArrayBuffer` constructor is actually exposed. */
  sharedArrayBuffer: boolean;
  /** Message for the UI. */
  message: string;
}

/**
 * Describe the cross-origin isolation state of `scope`.
 *
 * Isolation is reported only when `crossOriginIsolated` is `true` *and*
 * `SharedArrayBuffer` is exposed: browsers gate the constructor on the same
 * headers, so a mismatch means something upstream (proxy, CDN, embedding
 * context) stripped or rewrote them, and we would rather say so than let the
 * ring-buffer transport fail later at M1.
 */
export function describeIsolation(scope: IsolationScope): IsolationStatus {
  const isolated = scope.crossOriginIsolated === true;
  const sharedArrayBuffer = typeof scope.SharedArrayBuffer === 'function';

  if (isolated && sharedArrayBuffer) {
    return {
      isolated: true,
      sharedArrayBuffer: true,
      message: 'Cross-origin isolated — SharedArrayBuffer transport available.',
    };
  }

  if (isolated) {
    return {
      isolated: false,
      sharedArrayBuffer: false,
      message:
        'crossOriginIsolated is true but SharedArrayBuffer is missing — this browser or ' +
        'environment does not expose it. Falling back to the MessagePort transport (ADR-0002).',
    };
  }

  return {
    isolated: false,
    sharedArrayBuffer,
    message:
      `Not cross-origin isolated. Serve this page with "${COOP_HEADER}: ${COOP_VALUE}" and ` +
      `"${COEP_HEADER}: ${COEP_VALUE}". Until then the MessagePort fallback applies: ` +
      'reduced automation precision (ADR-0002).',
  };
}

/** Describe the real page, guarding against non-browser (SSR/node) scopes. */
export function currentIsolationStatus(): IsolationStatus {
  return describeIsolation(typeof globalThis === 'undefined' ? {} : (globalThis as IsolationScope));
}

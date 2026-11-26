import { resolve } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
// vitest/config re-exports vite's defineConfig with the `test` option typed in,
// so we don't need a separate vitest.config.ts.
import { defineConfig } from 'vitest/config';
// Explicit .ts extension: tsconfig.node.json is `module: nodenext`, which
// rejects extensionless relative imports, and Vite's native config loader
// warns without one. `allowImportingTsExtensions` covers the TS side.
import {
  COEP_HEADER,
  COEP_VALUE,
  COOP_HEADER,
  COOP_VALUE,
} from './src/lib/cross-origin-isolation.ts';

// Cross-origin isolation headers (ADR-0002, ARCHITECTURE.md §11). Without
// these the browser withholds `SharedArrayBuffer`, which is the primary
// UI <-> audio-thread transport from M1 on. `server` covers `npm run dev`;
// `preview` covers `npm run preview`, which serves the production build from
// `dist/` and is what Playwright's E2E run hits. In a real deployment the
// same two headers come from `oxidaw-server` / the ingress (see deploy/), not
// from Vite — these keep local dev and CI honest about the target environment.
//
// The values come from src/lib/cross-origin-isolation.ts rather than being
// restated here, so there is one copy for the app, the probe and the server
// to share. A unit test there pins those constants to the ADR.
const crossOriginIsolationHeaders = {
  [COOP_HEADER]: COOP_VALUE,
  [COEP_HEADER]: COEP_VALUE,
};

// The API (ADR-0017 §6). In production oxidaw-server serves this app and
// the API from one origin; in development and preview Vite forwards `/api`
// to a locally running server. With no server there, `/api/v1/meta` fails
// and the app simply doesn't offer accounts.
const apiProxy = {
  '/api': { target: process.env.OXIDAW_API_URL ?? 'http://localhost:8080' },
};

// https://vite.dev/config/
export default defineConfig({
  plugins: [svelte()],
  // Two pages: the marketing landing at `/` and the DAW at `/app/`.
  build: {
    rollupOptions: {
      input: {
        landing: resolve(import.meta.dirname, 'index.html'),
        app: resolve(import.meta.dirname, 'app/index.html'),
      },
    },
  },
  server: {
    headers: crossOriginIsolationHeaders,
    proxy: apiProxy,
    // Tests read shared fixtures from the Rust crates (the schema golden
    // file, tempo and span vectors), outside Vite's default allow-list.
    // Only under Vitest: the dev server has no reason to serve it.
    fs: process.env.VITEST
      ? {
          allow: [
            '.',
            '../crates/oxidaw-project/tests/fixtures',
            '../crates/oxidaw-render/tests/fixtures',
          ],
        }
      : undefined,
  },
  preview: { headers: crossOriginIsolationHeaders, proxy: apiProxy },
  // Without this, vitest resolves svelte's server-side (SSR) build even in
  // its browser-like happy-dom environment, and `mount()` throws — this is
  // the documented workaround from @sveltejs/vite-plugin-svelte for running
  // under vitest. https://vite.dev/config/shared-options.html#resolve-conditions
  resolve: process.env.VITEST ? { conditions: ['browser'] } : undefined,
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.{test,spec}.{ts,js}'],
    // e2e/ holds Playwright specs, which use a different runner/API and must
    // not be picked up by vitest.
    exclude: ['e2e/**', 'node_modules/**'],
  },
});

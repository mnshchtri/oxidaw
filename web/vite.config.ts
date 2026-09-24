import { svelte } from '@sveltejs/vite-plugin-svelte';
// vitest/config re-exports vite's defineConfig with the `test` option typed in,
// so we don't need a separate vitest.config.ts.
import { defineConfig } from 'vitest/config';

// Cross-origin isolation headers (ADR-0002, ARCHITECTURE.md §11). Without
// these the browser withholds `SharedArrayBuffer`, which is the primary
// UI <-> audio-thread transport from M1 on. `server` covers `npm run dev`;
// `preview` covers `npm run preview`, which serves the production build from
// `dist/` and is what Playwright's E2E run hits. In a real deployment the
// same two headers come from `oxidaw-server` / the ingress (see deploy/), not
// from Vite — these keep local dev and CI honest about the target environment.
//
// Values are duplicated as string literals in
// src/lib/cross-origin-isolation.ts; a unit test there pins both to the ADR so
// the two copies cannot drift silently.
const crossOriginIsolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

// https://vite.dev/config/
export default defineConfig({
  plugins: [svelte()],
  server: { headers: crossOriginIsolationHeaders },
  preview: { headers: crossOriginIsolationHeaders },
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

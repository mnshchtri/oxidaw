import { svelte } from '@sveltejs/vite-plugin-svelte';
// vitest/config re-exports vite's defineConfig with the `test` option typed in,
// so we don't need a separate vitest.config.ts.
import { defineConfig } from 'vitest/config';

// https://vite.dev/config/
export default defineConfig({
  plugins: [svelte()],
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

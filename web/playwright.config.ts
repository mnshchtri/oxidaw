import { defineConfig, devices } from '@playwright/test';

// M0 smoke test only (renders without crashing). Once M1 lands real audio,
// this gains the AudioWorklet + crossOriginIsolated assertions described in
// docs/MILESTONES.md's CI adjustment #4 — launched with
// --autoplay-policy=no-user-gesture-required since headless Chrome otherwise
// blocks audio autoplay, and asserting on AudioContext/engine state rather
// than on audible sound (headless has no real output device).
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:4173',
  },
  webServer: {
    command: 'npm run preview -- --port 4173',
    url: 'http://localhost:4173',
    reuseExistingServer: !process.env.CI,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});

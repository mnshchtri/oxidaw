import { defineConfig, devices } from '@playwright/test';

// M1 "hello audio" (docs/MILESTONES.md CI adjustment #4): asserts
// crossOriginIsolated, AudioContext.state === 'running', and telemetry-derived
// non-silence — launched with --autoplay-policy=no-user-gesture-required
// since headless Chrome otherwise blocks audio autoplay even from a
// Playwright-synthesized click, and asserting on AudioContext/engine state
// rather than on audible sound (headless has no real output device).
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
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: ['--autoplay-policy=no-user-gesture-required'],
        },
      },
    },
  ],
});

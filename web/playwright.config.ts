import { defineConfig, devices } from '@playwright/test';

// M1 "hello audio" (docs/MILESTONES.md CI adjustment #4): asserts
// crossOriginIsolated, AudioContext.state === 'running', and telemetry-derived
// non-silence — launched with --autoplay-policy=no-user-gesture-required
// since headless Chrome otherwise blocks audio autoplay even from a
// Playwright-synthesized click, and asserting on AudioContext/engine state
// rather than on audible sound (headless has no real output device).
// Recording (ADR-0012) uses Chrome's fake input device, a periodic beep,
// with the permission prompt auto-accepted.
// Account specs (ADR-0017 §7) need a real oxidaw-server and Postgres, so
// they only run when OXIDAW_E2E_API is set (the CI e2e job sets it). The
// server is the debug build (`cargo build -p oxidaw-server`) on a port of
// its own, and preview proxies `/api` to it.
const E2E_API = Boolean(process.env.OXIDAW_E2E_API);
const API_ADDRESS = '127.0.0.1:18080';

const preview = {
  command: 'npm run preview -- --port 4173',
  url: 'http://localhost:4173',
  reuseExistingServer: !process.env.CI,
  env: E2E_API ? { OXIDAW_API_URL: `http://${API_ADDRESS}` } : undefined,
};

const apiServer = {
  command: '../target/debug/oxidaw-server',
  url: `http://${API_ADDRESS}/healthz`,
  reuseExistingServer: !process.env.CI,
  env: {
    DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://oxidaw:oxidaw@localhost:5432/oxidaw',
    OXIDAW_JWT_SECRET: 'e2e secret, only for the Playwright run, 32+ bytes',
    OXIDAW_LISTEN: API_ADDRESS,
    // The MinIO from deploy/docker-compose.yml, or CI's.
    S3_ENDPOINT: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
    S3_BUCKET: 'oxidaw-e2e',
    S3_ACCESS_KEY: process.env.S3_ACCESS_KEY ?? 'oxidaw',
    S3_SECRET_KEY: process.env.S3_SECRET_KEY ?? 'oxidaw12345',
    S3_CREATE_BUCKET: 'true',
  },
};

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:4173',
  },
  webServer: E2E_API ? [apiServer, preview] : [preview],
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [
            '--autoplay-policy=no-user-gesture-required',
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
          ],
        },
      },
    },
  ],
});

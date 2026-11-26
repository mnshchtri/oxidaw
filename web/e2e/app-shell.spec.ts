import { test, expect } from '@playwright/test';
import { openEngineDrawer } from './helpers';

// These run against `npm run preview`, i.e. the real production build in
// dist/ — so a green run proves the production-build serving path sets the
// COOP/COEP headers, not just the dev server. Expand at M1 to also assert the
// AudioWorklet actually starts processing (see docs/MILESTONES.md CI
// adjustment #4).

test('app opens on the project hub', async ({ page }) => {
  await page.goto('/app/');
  await expect(page.getByTestId('project-hub')).toBeVisible();
  await expect(page.getByTestId('new-project-button')).toBeVisible();
});

test('production build serves the cross-origin isolation headers', async ({ page }) => {
  const response = await page.goto('/app/');

  // Assert before dereferencing: a navigation that never produced a response
  // should fail here, not as a TypeError on the next line.
  expect(response, 'navigation produced no response').not.toBeNull();
  const headers = response!.headers();

  expect(headers['cross-origin-opener-policy']).toBe('same-origin');
  expect(headers['cross-origin-embedder-policy']).toBe('require-corp');
});

test('the page is cross-origin isolated', async ({ page }) => {
  await page.goto('/app/');

  // The authoritative browser-side signal (ADR-0002, ARCHITECTURE.md §11).
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);

  // …and the capability it gates, which is what M1's ring buffer needs.
  expect(await page.evaluate(() => typeof SharedArrayBuffer === 'function')).toBe(true);

  // All good, so no warning above the page; the Engine drawer still says so.
  await expect(page.getByTestId('isolation-status')).toHaveCount(0);
  await openEngineDrawer(page);
  const status = page.getByTestId('audio-panel').getByTestId('isolation-status');
  await expect(status).toBeVisible();
  await expect(status).toHaveAttribute('data-isolated', 'true');
  await expect(status).toHaveAttribute('data-cross-origin-isolated', 'true');
  await expect(status).toContainText('crossOriginIsolated === true');
});

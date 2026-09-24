import { test, expect } from '@playwright/test';

// M0 smoke test: the app shell loads in a real browser. Expand at M1 to
// assert self.crossOriginIsolated === true and that the AudioWorklet
// actually starts processing (see docs/MILESTONES.md CI adjustment #4).
test('app shell loads', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Oxidaw')).toBeVisible();
});

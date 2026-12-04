import { expect, test } from '@playwright/test';

// The marketing landing page at `/` (web/index.html) on phone widths.
for (const width of [360, 390, 430]) {
  test(`the landing page does not scroll sideways at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/');
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(width);
  });
}

test('the landing nav collapses into a menu on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/');
  const nav = page.getByRole('navigation');
  const menu = nav.getByRole('button', { name: 'Menu' });
  const features = nav.getByRole('link', { name: 'Features' });

  await expect(features).toBeHidden();
  await menu.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await features.click();
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(features).toBeHidden();
  await expect(page).toHaveURL(/#features$/);
});

test('the landing nav shows its links and no menu button on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  const nav = page.getByRole('navigation');
  await expect(nav.getByRole('button', { name: 'Menu' })).toBeHidden();
  await expect(nav.getByRole('link', { name: 'Features' })).toBeVisible();
});

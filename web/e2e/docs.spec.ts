import { test, expect } from '@playwright/test';

// The docs are generated from ../docs by scripts/build-docs.mjs (run by
// `prebuild`), so these run against the same production build as the rest.

test('docs home renders and links into the docs', async ({ page }) => {
  await page.goto('/docs/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('understand it');
  await page.getByRole('link', { name: /Start with the architecture/ }).click();
  await expect(page).toHaveURL(/\/docs\/architecture\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test('architecture page renders every mermaid diagram without errors', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(m.text());
  });
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('requestfailed', (r) => problems.push(`failed: ${r.url()}`));
  await page.goto('/docs/architecture/');
  const diagrams = page.locator('pre.mermaid');
  const n = await diagrams.count();
  expect(n).toBeGreaterThanOrEqual(7);
  await expect(page.locator('pre.mermaid svg')).toHaveCount(n, { timeout: 20_000 });
  expect(problems).toEqual([]);
});

test('the sidebar navigates and filters', async ({ page }) => {
  await page.goto('/docs/architecture/');
  const side = page.getByRole('navigation', { name: 'Documentation' });
  await expect(side.getByRole('link', { name: 'Architecture' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await side.getByRole('link', { name: 'Milestones' }).click();
  await expect(page).toHaveURL(/\/docs\/milestones\/$/);

  await side.getByRole('searchbox').fill('tempo');
  await expect(side.getByRole('link', { name: /Tempo map/ })).toBeVisible();
  await expect(side.getByRole('link', { name: /Audio tracks/ })).toBeHidden();
  await side.getByRole('searchbox').fill('zzzz');
  await expect(side.getByText('No pages match.')).toBeVisible();
});

test('an ADR page shows its status and previous/next links', async ({ page }) => {
  await page.goto('/docs/adr/0010-tempo-map/');
  await expect(page.locator('.badge')).toHaveText('Accepted');
  await expect(page.locator('.pn .prev')).toContainText('0009');
  await expect(page.locator('.pn .next')).toContainText('0011');
});

test('the landing page links to the docs', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('navigation').getByRole('link', { name: 'Docs' }).click();
  await expect(page).toHaveURL(/\/docs\/$/);
});

test('every internal link in the docs resolves, fragments included', async ({ request }) => {
  const pages = new Map<string, string>();
  const queue = ['/docs/'];
  const broken: string[] = [];
  while (queue.length) {
    const path = queue.pop()!;
    if (pages.has(path)) continue;
    const res = await request.get(path);
    if (!res.ok()) {
      broken.push(`${path} -> ${res.status()}`);
      pages.set(path, '');
      continue;
    }
    const html = await res.text();
    pages.set(path, html);
    for (const m of html.matchAll(/href="(\/docs\/[^"#]*)(#[^"]*)?"/g)) {
      if (m[1].endsWith('/')) queue.push(m[1]);
    }
  }
  expect(pages.size).toBeGreaterThan(25);
  for (const [from, html] of pages) {
    for (const m of html.matchAll(/href="(\/[^"#]*)?(#[^"]*)?"/g)) {
      const target = m[1] || from;
      const frag = m[2]?.slice(1);
      if (m[1]) {
        const res = await request.get(target);
        if (!res.ok()) broken.push(`${from}: ${target} -> ${res.status()}`);
        else if (
          frag &&
          target.endsWith('/') &&
          !(pages.get(target) ?? (await res.text())).includes(`id="${frag}"`)
        ) {
          broken.push(`${from}: ${target}#${frag} has no such anchor`);
        }
      } else if (frag && !html.includes(`id="${frag}"`)) {
        broken.push(`${from}: #${frag} has no such anchor`);
      }
    }
  }
  expect(broken).toEqual([]);
});

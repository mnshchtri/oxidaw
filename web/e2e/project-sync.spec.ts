import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { encodeWav } from '../src/lib/audio/wav';
import { createProject } from './helpers';

// Projects, audio and presets in the account against a real oxidaw-server
// (ADR-0017 §3–§5).
// Skipped unless OXIDAW_E2E_API is set; see playwright.config.ts.
test.skip(!process.env.OXIDAW_E2E_API, 'needs oxidaw-server and Postgres (OXIDAW_E2E_API)');

const PASSWORD = 'correct horse battery';

function uniqueEmail(): string {
  return `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/** Signs a browser context in through the API; its cookie resumes the session on load. */
async function signIn(
  request: APIRequestContext,
  email: string,
  register: boolean,
): Promise<string> {
  const reply = await request.post(`/api/v1/auth/${register ? 'register' : 'login'}`, {
    data: { email, password: PASSWORD },
  });
  expect(reply.ok()).toBe(true);
  return ((await reply.json()) as { accessToken: string }).accessToken;
}

async function rename(page: Page, name: string): Promise<void> {
  const input = page.getByTestId('session-project-name');
  await input.fill(name);
  await input.press('Enter');
}

function projectId(page: Page): string {
  return page.url().split('/').at(-1)!;
}

/** Creates a project, moves it into the account, and opens it again. */
async function projectInAccount(page: Page, name: string): Promise<string> {
  await createProject(page, name);
  const id = projectId(page);
  await page.getByTestId('back-to-hub').click();
  const item = page.locator(`[data-project-id="${id}"]`);
  await item.getByTestId('move-to-account').click();
  await expect(item.getByTestId('project-location')).toHaveText('Account');
  await item.getByRole('link').click();
  await expect(page.getByTestId('sync-state')).toHaveAttribute('data-sync-state', 'synced');
  return id;
}

test('a project moved to the account opens in another browser', async ({ page, browser }) => {
  const email = uniqueEmail();
  await signIn(page.request, email, true);
  await page.goto('/app/');
  await expect(page.getByTestId('account-email')).toHaveText(email);

  await projectInAccount(page, 'Shared song');
  await rename(page, 'Shared song, edited');
  await expect(page.getByTestId('sync-state')).toHaveAttribute('data-sync-state', 'syncing');
  await expect(page.getByTestId('sync-state')).toHaveAttribute('data-sync-state', 'synced');

  const other = await browser.newContext();
  try {
    const second = await other.newPage();
    await signIn(second.request, email, false);
    await second.goto('/app/');
    const item = second.getByTestId('project-item');
    await expect(item).toHaveCount(1);
    await expect(item).toContainText('Shared song, edited');
    await expect(item).toContainText('not downloaded yet');
    await item.getByRole('link').click();
    await expect(second.getByTestId('session-project-name')).toHaveValue('Shared song, edited');
    await expect(second.getByTestId('sync-state')).toHaveAttribute('data-sync-state', 'synced');
  } finally {
    await other.close();
  }

  // Signing out takes the account's projects out of this browser.
  await page.getByTestId('back-to-hub').click();
  await page.getByTestId('sign-out-button').click();
  await expect(page.getByTestId('sign-in-button')).toBeVisible();
  await expect(page.getByTestId('no-projects')).toBeVisible();
});

test('imported audio follows the project to another browser', async ({ page, browser }) => {
  const email = uniqueEmail();
  await signIn(page.request, email, true);
  await page.goto('/app/');
  await projectInAccount(page, 'With a take');

  await page.getByTestId('empty-add-audio').click();
  const rate = 48_000;
  const pcm = Float32Array.from(
    { length: rate },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / rate),
  );
  await page.getByTestId('import-audio-input').setInputFiles({
    name: 'tone.wav',
    mimeType: 'audio/wav',
    buffer: Buffer.from(encodeWav(pcm, 1, rate)),
  });
  await expect(page.getByTestId('clip')).toHaveAttribute('data-asset-status', 'ready');
  await expect(page.getByTestId('sync-state')).toHaveAttribute('data-sync-state', 'syncing');
  await expect(page.getByTestId('sync-state')).toHaveAttribute('data-sync-state', 'synced');

  const other = await browser.newContext();
  try {
    const second = await other.newPage();
    await signIn(second.request, email, false);
    await second.goto('/app/');
    await second.getByTestId('project-item').getByRole('link').click();
    // Not in this browser's storage: fetched from the account, then decoded.
    const clip = second.getByTestId('clip');
    await expect(clip).toHaveCount(1);
    await expect(clip).toHaveAttribute('data-asset-status', 'ready');
  } finally {
    await other.close();
  }
});

test('a conflicting edit asks, and keeping this version wins', async ({ page }) => {
  const token = await signIn(page.request, uniqueEmail(), true);
  await page.goto('/app/');
  const id = await projectInAccount(page, 'Contested');

  // Another browser uploads first.
  const auth = { Authorization: `Bearer ${token}` };
  const current = await page.request.get(`/api/v1/projects/${id}`, { headers: auth });
  const doc = (await current.json()) as Record<string, unknown>;
  const theirs = await page.request.put(`/api/v1/projects/${id}`, {
    headers: { ...auth, 'If-Match': current.headers()['etag']! },
    data: { ...doc, name: 'Their edit' },
  });
  expect(theirs.status()).toBe(200);

  await rename(page, 'My edit');
  await expect(page.getByTestId('conflict-dialog')).toBeVisible();
  await expect(page.getByTestId('sync-state')).toHaveAttribute('data-sync-state', 'conflict');
  await page.getByTestId('conflict-keep-mine').click();
  await expect(page.getByTestId('conflict-dialog')).toHaveCount(0);
  await expect(page.getByTestId('sync-state')).toHaveAttribute('data-sync-state', 'synced');

  const after = await page.request.get(`/api/v1/projects/${id}`, { headers: auth });
  expect(((await after.json()) as { name: string }).name).toBe('My edit');
  // Their edit is kept in the history.
  const versions = await page.request.get(`/api/v1/projects/${id}/versions`, { headers: auth });
  expect(((await versions.json()) as { name: string }[]).map((v) => v.name)).toContain(
    'Their edit',
  );
});

/** Opens the preset menu of an audio track's rack with one effect, in a new project. */
async function presetMenu(page: Page, name: string) {
  await createProject(page, name);
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('track-fx-button').click();
  const rack = page.getByTestId('effect-rack');
  await rack.getByTestId('add-effect-button').click();
  await rack.getByTestId('add-effect-eq3').click();
  await rack.getByTestId('preset-menu-button').click();
  return rack.getByTestId('preset-popover');
}

test('a preset saved before signing in moves to the account', async ({ page, browser }) => {
  await page.goto('/app/');
  let popover = await presetMenu(page, 'Presets here');
  await popover.getByTestId('preset-name-input').fill('Before sign-in');
  await popover.getByTestId('save-preset-button').click();
  await expect(popover.getByTestId('user-preset')).toHaveText(/Before sign-in/);
  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');

  const email = uniqueEmail();
  await signIn(page.request, email, true);
  await page.reload();
  await page.getByTestId('track-fx-button').click();
  const rack = page.getByTestId('effect-rack');
  await rack.getByTestId('preset-menu-button').click();
  popover = rack.getByTestId('preset-popover');
  await expect(popover.getByTestId('user-preset')).toHaveCount(0);
  await expect(popover.getByTestId('browser-preset')).toHaveText(/Before sign-in/);
  await popover.getByTestId('move-preset-button').click();
  await expect(popover.getByTestId('browser-preset')).toHaveCount(0);
  await expect(popover.getByTestId('user-preset')).toHaveText(/Before sign-in/);

  const other = await browser.newContext();
  try {
    const second = await other.newPage();
    await signIn(second.request, email, false);
    await second.goto('/app/');
    await expect(second.getByTestId('account-email')).toHaveText(email);
    const theirs = await presetMenu(second, 'Presets there');
    await expect(theirs.getByTestId('user-preset')).toHaveText(/Before sign-in/);
  } finally {
    await other.close();
  }
});

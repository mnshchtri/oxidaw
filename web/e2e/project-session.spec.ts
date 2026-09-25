import { test, expect } from '@playwright/test';
import { createProject } from './helpers';

// The project/session flow (docs/adr/0008): create from the hub, add and
// edit tracks, and find everything again after a reload — IndexedDB is the
// only store, so a reload is the real persistence check. Each Playwright
// test gets a fresh browser context, hence a fresh, empty IndexedDB.

test('creates a project, adds one track of each kind, and keeps them across a reload', async ({
  page,
}) => {
  await createProject(page, 'Persisted song');

  await page.getByTestId('empty-add-audio').click();
  for (const kind of ['instrument', 'drumMachine']) {
    await page.getByTestId('add-track-button').click();
    await page.getByTestId(`add-track-${kind}`).click();
  }
  await expect(page.getByTestId('track-header')).toHaveCount(3);

  const names = page.getByTestId('track-name-input');
  await names.nth(0).fill('Lead vocal');
  await names.nth(0).press('Enter');
  await page.getByTestId('mute-button').nth(2).click();

  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.reload();

  await expect(page.getByTestId('track-header')).toHaveCount(3);
  await expect(page.getByTestId('session-project-name')).toHaveValue('Persisted song');
  await expect(names.nth(0)).toHaveValue('Lead vocal');
  await expect(names.nth(1)).toHaveValue('Instrument');
  await expect(names.nth(2)).toHaveValue('Drums');
  await expect(page.getByTestId('mute-button').nth(2)).toHaveAttribute('aria-pressed', 'true');

  // …and the hub lists it.
  await page.getByTestId('back-to-hub').click();
  const item = page.getByTestId('project-item');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('Persisted song');
  await expect(item).toContainText('3 tracks');
});

test('undo and redo a track edit from the keyboard', async ({ page }) => {
  await createProject(page);
  await page.getByTestId('empty-add-instrument').click();
  await expect(page.getByTestId('track-header')).toHaveCount(1);

  // Focus a non-text control, so the shortcut isn't a text field's own undo.
  await page.getByTestId('solo-button').first().click();
  await expect(page.getByTestId('solo-button').first()).toHaveAttribute('aria-pressed', 'true');

  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('solo-button').first()).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('track-header')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.getByTestId('track-header')).toHaveCount(1);
});

test('play advances the session timecode, pause holds it', async ({ page }) => {
  await createProject(page);
  const timecode = page.getByTestId('session-timecode');
  await expect(timecode).toContainText('1.1.1');

  await page.getByTestId('session-play-button').click();
  await expect(timecode).not.toContainText('0:00.000', { timeout: 15_000 });

  await page.getByTestId('session-play-button').click();
  await expect(page.getByTestId('session-play-button')).toHaveAttribute('aria-label', 'Play');
  // Stop lands at the engine's next block, and the readout lags a frame
  // behind that, so the timecode may tick briefly after the click. Wait
  // for it to settle, then check that it stays settled.
  let held = '';
  await expect(async () => {
    held = (await timecode.textContent()) ?? '';
    await page.waitForTimeout(150);
    expect(await timecode.textContent()).toBe(held);
  }).toPass({ timeout: 5_000 });
  await page.waitForTimeout(500);
  await expect(timecode).toHaveText(held);
});

test('deleting a project from the hub asks first', async ({ page }) => {
  await createProject(page, 'Doomed');
  await page.getByTestId('back-to-hub').click();

  await page.getByRole('button', { name: 'Delete Doomed' }).click();
  await page.getByRole('button', { name: 'Keep' }).click();
  await expect(page.getByTestId('project-item')).toHaveCount(1);

  await page.getByRole('button', { name: 'Delete Doomed' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByTestId('no-projects')).toBeVisible();
});

import { test, expect } from '@playwright/test';
import { createProject } from './helpers';

// Recording (docs/adr/0012): arm a track, see the input on its meter,
// record a take from Chrome's fake input device (a periodic beep), and
// find the take again after a reload.

test.use({ permissions: ['microphone'] });

test('records a take from the input onto an armed track', async ({ page }) => {
  await createProject(page, 'Recording');
  await page.getByTestId('empty-add-audio').click();

  const record = page.getByTestId('record-button');
  await expect(record).toBeDisabled(); // nothing armed yet

  await page.getByTestId('arm-button').click();
  await expect(page.getByTestId('arm-button')).toHaveAttribute('aria-pressed', 'true');
  await expect(record).toBeEnabled();

  // While armed, the track's meter shows the input: the beep comes through.
  const meter = page.getByTestId('track-header').getByTestId('level-meter');
  await expect(async () => {
    const db = Number(await meter.getAttribute('data-level-db'));
    expect(db, `input level ${db} dB`).toBeGreaterThan(-60);
  }).toPass({ timeout: 10_000 });

  await page.keyboard.press('r');
  await expect(record).toHaveAttribute('data-state', 'recording');
  await page.waitForTimeout(1500);
  await record.click();
  await expect(record).toHaveAttribute('data-state', 'idle');

  const clip = page.getByTestId('clip');
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute('data-asset-status', 'ready');
  await expect(clip).toContainText('take 1');
  await expect(page.getByTestId('recording-error')).toHaveCount(0);

  // One undo step removes the take, and redo brings it back.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(clip).toHaveCount(1);

  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.reload();
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute('data-asset-status', 'ready');
  // Arming isn't saved: a reopened session never opens the input by itself.
  await expect(page.getByTestId('arm-button')).toHaveAttribute('aria-pressed', 'false');
});

test('a second take on the same track is numbered after the first', async ({ page }) => {
  await createProject(page, 'Two takes');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('arm-button').click();
  const record = page.getByTestId('record-button');
  await expect(record).toBeEnabled();
  for (let n = 0; n < 2; n++) {
    await record.click();
    await expect(record).toHaveAttribute('data-state', 'recording');
    await page.waitForTimeout(500);
    // Space stops playback, and with it the recording.
    await page.keyboard.press('Space');
    await expect(record).toHaveAttribute('data-state', 'idle');
  }
  await expect(page.getByTestId('clip')).toHaveCount(2);
  await expect(page.getByTestId('clip').last()).toContainText('take 2');
});

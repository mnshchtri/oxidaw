import { test, expect } from '@playwright/test';
import { createProject } from './helpers';

// Recording timing (docs/adr/0014): the metronome and count-in toggles and
// the click volume are remembered per browser; a count-in holds the
// playhead for a bar before the take starts; and the loopback measurement
// runs end to end. Chrome's fake input plays its own beep, not our clicks,
// so the measurement can't succeed here: the test checks that it runs,
// reports, and puts the playhead back. A real loopback is checked by hand.

test.use({ permissions: ['microphone'] });

test('the metronome settings persist across a reload', async ({ page }) => {
  await createProject(page, 'Metronome settings');
  const click = page.getByTestId('metronome-toggle');
  const countIn = page.getByTestId('count-in-toggle');
  await expect(click).toHaveAttribute('aria-pressed', 'false');
  await expect(countIn).toHaveAttribute('aria-pressed', 'false');
  await click.click();
  await countIn.click();
  await page.getByTestId('input-drawer-toggle').click();
  await page.getByTestId('click-volume').fill('-12');

  await page.reload();
  await expect(click).toHaveAttribute('aria-pressed', 'true');
  await expect(countIn).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('input-drawer-toggle').click();
  await expect(page.getByTestId('click-volume')).toHaveValue('-12');
});

test('a count-in holds the playhead for a bar, then the take records', async ({ page }) => {
  await createProject(page, 'Count-in');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('count-in-toggle').click();
  await page.getByTestId('arm-button').click();
  const record = page.getByTestId('record-button');
  await expect(record).toBeEnabled();

  // A 4/4 bar at 120 BPM is 2 s: the playhead waits at the start meanwhile.
  await record.click();
  await expect(record).toHaveAttribute('data-counting-in', 'true');
  const timecode = page.getByTestId('session-timecode');
  await page.waitForTimeout(1000);
  await expect(record).toHaveAttribute('data-counting-in', 'true');
  await expect(timecode).toContainText('0:00.000');

  await expect(record).toHaveAttribute('data-counting-in', 'false', { timeout: 3000 });
  await expect(timecode).not.toContainText('0:00.000');
  await page.waitForTimeout(500);
  await record.click();
  await expect(record).toHaveAttribute('data-state', 'idle');
  await expect(page.getByTestId('clip')).toHaveCount(1);
  await expect(page.getByTestId('recording-error')).toHaveCount(0);
});

test('the loopback measurement runs and puts the playhead back', async ({ page }) => {
  await createProject(page, 'Calibration');
  await page.getByTestId('input-drawer-toggle').click();
  await page.getByTestId('input-open-button').click();
  await expect(page.getByTestId('input-status')).toBeVisible();

  const measure = page.getByTestId('calibrate-button');
  await measure.click();
  await expect(measure).toHaveText('Measuring…');
  // Play and Record wait while it runs.
  await expect(page.getByTestId('session-play-button')).toBeDisabled();
  // Eight clicks at 120 BPM take about 4 s.
  await expect(page.getByTestId('calibration-result')).toBeVisible({ timeout: 10_000 });
  await expect(measure).toHaveText('Measure');
  await expect(page.getByTestId('calibration-error')).toHaveCount(0);
  await expect(page.getByTestId('session-timecode')).toContainText('0:00.000');
  await expect(page.getByTestId('session-play-button')).toBeEnabled();
});

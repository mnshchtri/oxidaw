import { test, expect, type Page } from '@playwright/test';
import { encodeWav } from '../src/lib/audio/wav';
import { createProject } from './helpers';

// M2 audio tracks (docs/adr/0009): import a file, see its clip, hear it
// through the meters, and find it again after a reload. The file is
// generated here, not committed: a 440 Hz sine at half scale.

const RATE = 48_000;
const SECONDS = 4;

function toneWav(): Buffer {
  const pcm = Float32Array.from(
    { length: RATE * SECONDS },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / RATE),
  );
  return Buffer.from(encodeWav(pcm, 1, RATE));
}

async function importTone(page: Page): Promise<void> {
  await page.getByTestId('import-audio-input').setInputFiles({
    name: 'tone.wav',
    mimeType: 'audio/wav',
    buffer: toneWav(),
  });
}

function masterLevel(page: Page) {
  return page.getByTestId('master-strip').getByTestId('level-meter');
}

/** Waits for the master meter's reading (whole dB) to satisfy `check`. */
async function expectMasterLevel(page: Page, check: (db: number) => boolean): Promise<void> {
  await expect(async () => {
    const db = Number(await masterLevel(page).getAttribute('data-level-db'));
    expect(check(db), `master level ${db} dB`).toBe(true);
  }).toPass({ timeout: 10_000 });
}

test('imports a file onto an audio track and plays it', async ({ page }) => {
  await createProject(page, 'Audio import');
  await page.getByTestId('empty-add-audio').click();
  await importTone(page);

  const clip = page.getByTestId('clip');
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute('data-asset-status', 'ready');
  await expect(clip).toContainText('tone');

  await page.getByTestId('session-play-button').click();
  // A −6 dBFS sine, panned centre: comfortably above −20 dB on the meter.
  await expectMasterLevel(page, (db) => db > -20);

  // Mute is folded into the track's gain, so the master falls silent.
  await page.getByTestId('mute-button').first().click();
  await expectMasterLevel(page, (db) => db <= -60);

  await page.getByTestId('session-play-button').click();
  await page.getByTestId('return-to-start-button').click();
  await expect(page.getByTestId('session-timecode')).toContainText('0:00.000');
});

test('keeps imported audio across a reload, and deletes a clip with undo', async ({ page }) => {
  await createProject(page, 'Audio persistence');
  await page.getByTestId('empty-add-audio').click();
  await importTone(page);
  await expect(page.getByTestId('clip')).toHaveAttribute('data-asset-status', 'ready');

  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.reload();

  // Decoded again from the copy in OPFS.
  const clip = page.getByTestId('clip');
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute('data-asset-status', 'ready');

  await clip.click();
  await expect(clip).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Delete');
  await expect(clip).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute('data-asset-status', 'ready');
});

test('clicking the ruler moves the playhead', async ({ page }) => {
  await createProject(page, 'Seek');
  // The engine starts on the first Play; seeking needs it running.
  await page.getByTestId('session-play-button').click();
  await page.getByTestId('session-play-button').click();

  // The timeline is 60 px/s (Timeline's PX_PER_SECOND), so at 4/4 and
  // 120 BPM a bar is 120 px: bar 5 starts at 480 px, 8 s; 6 px further is 0.1 s.
  await page.getByTestId('ruler').click({ position: { x: 4 * 120 + 6, y: 10 } });
  await expect(page.getByTestId('session-timecode')).toContainText('5.1.1');
  await expect(page.getByTestId('session-timecode')).toContainText('0:08.1');

  await page.keyboard.press('Home');
  await expect(page.getByTestId('session-timecode')).toContainText('0:00.000');
});

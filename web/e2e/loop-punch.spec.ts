import { test, expect, type Page } from '@playwright/test';
import { createProject } from './helpers';

// Loop and punch (docs/adr/0015, R3a): draw a loop region above the ruler,
// hear playback wrap inside it, and punch-record a take that's cut to the
// region and stops by itself. At the default 120 BPM in 4/4 the timeline
// draws a beat as 30 px and a bar as 120 px.

test.use({ permissions: ['microphone'] });

const BEAT_PX = 30;

/** Drags across the loop strip from beat `from` to beat `to` (snap is on by default). */
async function drawLoop(page: Page, from: number, to: number): Promise<void> {
  const strip = (await page.getByTestId('loop-strip').boundingBox())!;
  const y = strip.y + strip.height / 2;
  await page.mouse.move(strip.x + from * BEAT_PX + 2, y);
  await page.mouse.down();
  await page.mouse.move(strip.x + to * BEAT_PX - 2, y, { steps: 5 });
  await page.mouse.up();
}

/** The session clock, in seconds. */
async function clockSeconds(page: Page): Promise<number> {
  const text = await page.getByTestId('session-timecode').locator('.clock').innerText();
  const [minutes, seconds] = text.split(':');
  return Number(minutes) * 60 + Number(seconds);
}

test('a drawn loop region wraps playback and each change is one undo step', async ({ page }) => {
  await createProject(page, 'Loop');
  const loopToggle = page.getByTestId('loop-toggle');
  await expect(loopToggle).toBeDisabled(); // no region yet

  await drawLoop(page, 0, 4);
  const region = page.getByTestId('loop-region');
  await expect(region).toHaveAttribute('data-start-beat', '0');
  await expect(region).toHaveAttribute('data-end-beat', '4');
  await expect(loopToggle).toHaveAttribute('aria-pressed', 'false');

  // Clicking the region switches Loop on; L switches it too.
  const drawn = (await region.boundingBox())!;
  await page.mouse.click(drawn.x + drawn.width / 2, drawn.y + drawn.height / 2);
  await expect(loopToggle).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('l');
  await expect(loopToggle).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('l');
  await expect(loopToggle).toHaveAttribute('aria-pressed', 'true');

  // One bar is 2 s: after 3 s of playback the playhead is back inside it.
  await page.getByTestId('session-play-button').click();
  await page.waitForTimeout(3000);
  const seconds = await clockSeconds(page);
  await page.keyboard.press('Space');
  expect(seconds, `playhead at ${seconds} s`).toBeLessThan(2);
  expect(seconds).toBeGreaterThan(0);

  // Drag the region's body one bar to the right.
  const box = (await region.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 4 * BEAT_PX, box.y + box.height / 2, {
    steps: 5,
  });
  await page.mouse.up();
  await expect(region).toHaveAttribute('data-start-beat', '4');
  await expect(region).toHaveAttribute('data-end-beat', '8');

  await page.keyboard.press('ControlOrMeta+z'); // the move
  await expect(region).toHaveAttribute('data-start-beat', '0');
  await page.keyboard.press('ControlOrMeta+z'); // the L
  await page.keyboard.press('ControlOrMeta+z'); // the other L
  await page.keyboard.press('ControlOrMeta+z'); // the click
  await expect(loopToggle).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('ControlOrMeta+z'); // the drawing
  await expect(region).toHaveCount(0);
});

test('a punch take plays a bar of pre-roll, is cut to the region and stops by itself', async ({
  page,
}) => {
  await createProject(page, 'Punch');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('arm-button').click();
  const record = page.getByTestId('record-button');
  await expect(record).toBeEnabled();

  // Bar 3 (beats 8..12). Loop on blocks recording until R3b.
  await drawLoop(page, 8, 12);
  await page.keyboard.press('l');
  await expect(record).toBeDisabled();
  await page.keyboard.press('l');
  await page.keyboard.press('p');
  await expect(page.getByTestId('punch-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(record).toBeEnabled();

  // Pre-roll from beat 4 (2 s), punch-in at 4 s, out at 6 s, stop at 8 s.
  await record.click();
  await expect(record).toHaveAttribute('data-state', 'recording');
  await expect(page.getByTestId('punch-toggle')).toBeDisabled();
  await expect(record).toHaveAttribute('data-state', 'idle', { timeout: 12_000 });
  expect(await clockSeconds(page)).toBeGreaterThanOrEqual(8);

  const clip = page.getByTestId('clip');
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute('data-asset-status', 'ready');
  await expect(page.getByTestId('recording-error')).toHaveCount(0);
  // To the pixel (a frame-exact check is take-window.test.ts); the clip's
  // box includes its 1 px border on each side.
  const lane = (await page.getByTestId('track-lane').boundingBox())!;
  const box = (await clip.boundingBox())!;
  expect(box.x - lane.x).toBeCloseTo(8 * BEAT_PX, 0);
  expect(box.width - 2).toBeCloseTo(4 * BEAT_PX, 0);
});

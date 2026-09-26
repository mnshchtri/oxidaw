import { test, expect, type Page } from '@playwright/test';
import { encodeWav } from '../src/lib/audio/wav';
import { createProject } from './helpers';

// E2b copy, cut and paste, and marquee selection (docs/adr/0016 §5, §6).
// The timeline is 60 px/s, so at 120 BPM a beat is 30 px; the 4 s test
// clip is 240 px wide.

const RATE = 48_000;

function silenceWav(): Buffer {
  return Buffer.from(encodeWav(new Float32Array(4 * RATE), 1, RATE));
}

/** A project with `tracks` audio tracks and the test clip at the start of each of `withClips`. */
async function setup(page: Page, name: string, tracks: number, withClips: number[]) {
  await createProject(page, name);
  await page.getByTestId('empty-add-audio').click();
  for (let i = 1; i < tracks; i++) {
    await page.getByTestId('add-track-button').click();
    await page.getByTestId('add-track-audio').click();
  }
  const lanes = page.getByTestId('track-lane');
  await expect(lanes).toHaveCount(tracks);
  for (const i of withClips) {
    await page
      .getByTestId('import-audio-input')
      .nth(i)
      .setInputFiles({ name: 'silence.wav', mimeType: 'audio/wav', buffer: silenceWav() });
    await expect(lanes.nth(i).getByTestId('clip')).toHaveCount(1);
  }
  return lanes;
}

test('copies a clip and pastes it at the playhead, one undo step', async ({ page }) => {
  const lanes = await setup(page, 'Copy and paste', 1, [0]);
  const clips = lanes.first().getByTestId('clip');
  await clips.first().click();
  await page.keyboard.press('ControlOrMeta+c');

  // The engine starts on the first Play; seeking needs it running.
  await page.getByTestId('session-play-button').click();
  await page.getByTestId('session-play-button').click();
  await page.getByTestId('ruler').click({ position: { x: 300, y: 10 } });
  await expect(page.getByTestId('session-timecode')).toContainText('0:05.000');

  await page.keyboard.press('ControlOrMeta+v');
  await expect(clips).toHaveCount(2);
  await expect(clips.nth(1)).toHaveCSS('left', '300px');
  // The copy is selected, and the original isn't.
  await expect(clips.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(clips.nth(0)).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clips).toHaveCount(1);
});

test('cut, then “Paste here” on another track moves the clip', async ({ page }) => {
  const lanes = await setup(page, 'Cut and paste here', 2, [0]);
  await lanes.first().getByTestId('clip').click();
  await page.keyboard.press('ControlOrMeta+x');
  await expect(page.getByTestId('clip')).toHaveCount(0);

  // 110 px is 3.67 beats, snapped to 4 (120 px).
  await lanes.nth(1).click({ button: 'right', position: { x: 110, y: 20 } });
  await page.getByRole('menuitem', { name: 'Paste here' }).click();
  const pasted = lanes.nth(1).getByTestId('clip');
  await expect(pasted).toHaveCount(1);
  await expect(pasted).toHaveCSS('left', '120px');
  await expect(lanes.first().getByTestId('clip')).toHaveCount(0);

  // Paste and cut are one undo step each.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('clip')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(lanes.first().getByTestId('clip')).toHaveCount(1);
});

test('a marquee selects the clips it touches; Escape puts the selection back', async ({ page }) => {
  const lanes = await setup(page, 'Marquee', 2, [0, 1]);
  const [first, second] = [lanes.nth(0).getByTestId('clip'), lanes.nth(1).getByTestId('clip')];
  const top = (await lanes.nth(0).boundingBox())!;
  const bottom = (await lanes.nth(1).boundingBox())!;

  // From empty space right of the clips up on the first row, down and left into the second.
  const drag = async (release: boolean) => {
    await page.mouse.move(top.x + 400, top.y + 10);
    await page.mouse.down();
    await page.mouse.move(bottom.x + 200, bottom.y + 30, { steps: 5 });
    if (release) await page.mouse.up();
  };
  await drag(true);
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('marquee')).toHaveCount(0);

  // Escape during a new marquee restores the selection from before it.
  await first.click();
  await expect(second).toHaveAttribute('aria-pressed', 'false');
  await drag(false);
  await expect(page.getByTestId('marquee')).toBeVisible();
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  await expect(second).toHaveAttribute('aria-pressed', 'false');

  // A plain click on empty space still clears it.
  await lanes.nth(0).click({ position: { x: 400, y: 10 } });
  await expect(first).toHaveAttribute('aria-pressed', 'false');
});

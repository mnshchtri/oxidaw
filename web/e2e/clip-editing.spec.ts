import { test, expect, type Locator, type Page } from '@playwright/test';
import { encodeWav } from '../src/lib/audio/wav';
import { createProject } from './helpers';

// E1 clip editing (docs/adr/0013): move with snap, trim, split, duplicate
// and mute, each one undo step. The timeline is 60 px/s, so at 120 BPM a
// beat is 30 px; the 4 s test clip is 240 px wide.

const RATE = 48_000;

function silenceWav(): Buffer {
  return Buffer.from(encodeWav(new Float32Array(4 * RATE), 1, RATE));
}

/** Presses at `x` px into the clip (negative: from its right end), drags `dx` px, and releases. */
async function dragClip(page: Page, clip: Locator, x: number, dx: number): Promise<void> {
  const box = (await clip.boundingBox())!;
  const from = { x: box.x + (x < 0 ? box.width + x : x), y: box.y + box.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx, from.y, { steps: 5 });
  await page.mouse.up();
}

test('moves, trims, splits, duplicates and mutes a clip, one undo step each', async ({ page }) => {
  await createProject(page, 'Clip editing');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('import-audio-input').setInputFiles({
    name: 'silence.wav',
    mimeType: 'audio/wav',
    buffer: silenceWav(),
  });
  const clips = page.getByTestId('clip');
  await expect(clips).toHaveCount(1);
  const clip = clips.first();
  await expect(clip).toHaveCSS('left', '0px');
  await expect(clip).toHaveCSS('width', '240px');

  // Move: 50 px is 1.67 beats, snapped to 2 (60 px). One undo step.
  await dragClip(page, clip, 120, 50);
  await expect(clip).toHaveCSS('left', '60px');
  await expect(clip).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveCSS('left', '0px');
  await page.keyboard.press('ControlOrMeta+y');
  await expect(clip).toHaveCSS('left', '60px');

  // Alt bypasses snap; Escape cancels a drag in progress.
  await page.keyboard.down('Alt');
  await dragClip(page, clip, 120, 50);
  await page.keyboard.up('Alt');
  await expect(clip).toHaveCSS('left', '110px');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveCSS('left', '60px');
  const box = (await clip.boundingBox())!;
  await page.mouse.move(box.x + 120, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 220, box.y + 10, { steps: 5 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(clip).toHaveCSS('left', '60px');

  // Trim the end: 40 px in from the right end lands 6.67 beats in, snapped to 7.
  await dragClip(page, clip, -2, -40);
  await expect(clip).toHaveCSS('width', '210px');
  await expect(clip).toHaveCSS('left', '60px');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveCSS('width', '240px');

  // Split at the playhead with S: beat 6 (3 s, 180 px) cuts it in half.
  // The engine starts on the first Play; seeking needs it running.
  await page.getByTestId('session-play-button').click();
  await page.getByTestId('session-play-button').click();
  await page.getByTestId('ruler').click({ position: { x: 180, y: 10 } });
  await expect(page.getByTestId('session-timecode')).toContainText('0:03.000');
  await clip.click();
  await page.keyboard.press('s');
  await expect(clips).toHaveCount(2);
  await expect(clips.nth(0)).toHaveCSS('width', '120px');
  await expect(clips.nth(1)).toHaveCSS('left', '180px');
  await expect(clips.nth(1)).toHaveCSS('width', '120px');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clips).toHaveCount(1);
  await expect(clip).toHaveCSS('width', '240px');

  // Duplicate from the context menu: the copy starts where the clip ends.
  await clip.click({ button: 'right' });
  const menu = page.getByTestId('context-menu');
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(menu).toHaveCount(0);
  await expect(clips).toHaveCount(2);
  await expect(clips.nth(1)).toHaveCSS('left', '300px');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clips).toHaveCount(1);

  // M mutes the selection.
  await clip.click();
  await page.keyboard.press('m');
  await expect(clip).toHaveClass(/muted/);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).not.toHaveClass(/muted/);

  // Edits persist.
  await dragClip(page, clip, 120, 50);
  await expect(clip).toHaveCSS('left', '120px');
  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.reload();
  await expect(clips.first()).toHaveCSS('left', '120px');
});

test('moves a clip to another audio track and renames it from the menu', async ({ page }) => {
  await createProject(page, 'Clip tracks');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('add-track-button').click();
  await page.getByTestId('add-track-audio').click();
  const lanes = page.getByTestId('track-lane');
  await expect(lanes).toHaveCount(2);
  await page.getByTestId('import-audio-input').first().setInputFiles({
    name: 'silence.wav',
    mimeType: 'audio/wav',
    buffer: silenceWav(),
  });
  await expect(lanes.nth(0).getByTestId('clip')).toHaveCount(1);

  // Down one lane, in one undo step.
  const clip = page.getByTestId('clip');
  const from = (await clip.boundingBox())!;
  const to = (await lanes.nth(1).boundingBox())!;
  await page.mouse.move(from.x + 100, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 100, to.y + to.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(lanes.nth(1).getByTestId('clip')).toHaveCount(1);
  await expect(lanes.nth(0).getByTestId('clip')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(lanes.nth(0).getByTestId('clip')).toHaveCount(1);

  // Rename… edits the label in place; Enter commits.
  await clip.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const field = page.getByTestId('clip-rename');
  await expect(field).toBeFocused();
  await field.fill('Verse');
  await field.press('Enter');
  await expect(field).toHaveCount(0);
  await expect(clip).toContainText('Verse');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveAttribute('aria-label', 'Clip silence');
});

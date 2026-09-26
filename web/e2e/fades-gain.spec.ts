import { test, expect, type Locator, type Page } from '@playwright/test';
import { encodeWav } from '../src/lib/audio/wav';
import { createProject } from './helpers';

// E2a fades and clip gain (docs/adr/0016 §4): the corner handles set the
// fades, the top-centre handle the gain, each drag one undo step. The
// timeline is 60 px/s, so at 48 kHz a pixel is 800 frames and the 4 s
// test clip is 240 px wide.

const RATE = 48_000;

function silenceWav(): Buffer {
  return Buffer.from(encodeWav(new Float32Array(4 * RATE), 1, RATE));
}

/** Drags a handle by `dx`, `dy` px from its centre. */
async function dragHandle(page: Page, handle: Locator, dx: number, dy = 0): Promise<void> {
  const box = (await handle.boundingBox())!;
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 5 });
  await page.mouse.up();
}

test('fade and gain handles set a clip’s fades and gain, one undo step each', async ({ page }) => {
  await createProject(page, 'Fades and gain');
  await page.getByTestId('empty-add-audio').click();
  await page.getByTestId('import-audio-input').setInputFiles({
    name: 'silence.wav',
    mimeType: 'audio/wav',
    buffer: silenceWav(),
  });
  const clip = page.getByTestId('clip').first();
  await expect(clip).toHaveCSS('width', '240px');
  // The handles show on a selected clip.
  await clip.click({ position: { x: 120, y: 30 } });

  // Fade in: 60 px is 48 000 frames. Fades don't snap.
  await dragHandle(page, clip.getByTestId('fade-in-handle'), 60);
  await expect(clip).toHaveAttribute('data-fade-in', '48000');
  await expect(clip).toHaveCSS('left', '0px');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveAttribute('data-fade-in', '0');
  await page.keyboard.press('ControlOrMeta+y');
  await expect(clip).toHaveAttribute('data-fade-in', '48000');

  // Fade out: dragging left lengthens it. Escape cancels a drag.
  await dragHandle(page, clip.getByTestId('fade-out-handle'), -30);
  await expect(clip).toHaveAttribute('data-fade-out', '24000');
  const handle = (await clip.getByTestId('fade-out-handle').boundingBox())!;
  await page.mouse.move(handle.x + 4, handle.y + 4);
  await page.mouse.down();
  await page.mouse.move(handle.x - 50, handle.y + 4, { steps: 5 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(clip).toHaveAttribute('data-fade-out', '24000');

  // Gain: 12 px up is +3 dB, shown in the name strip.
  await expect(clip.getByTestId('clip-gain')).toHaveCount(0);
  await dragHandle(page, clip.getByTestId('gain-handle'), 0, -12);
  await expect(clip).toHaveAttribute('data-gain-db', '3');
  await expect(clip.getByTestId('clip-gain')).toHaveText('+3.0 dB');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip.getByTestId('clip-gain')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+y');

  // The menu removes the fades and resets the gain, each one step.
  const menu = page.getByTestId('context-menu');
  await clip.click({ button: 'right', position: { x: 120, y: 30 } });
  await menu.getByRole('menuitem', { name: 'Remove fades' }).click();
  await expect(clip).toHaveAttribute('data-fade-in', '0');
  await expect(clip).toHaveAttribute('data-fade-out', '0');
  await clip.click({ button: 'right', position: { x: 120, y: 30 } });
  await menu.getByRole('menuitem', { name: 'Reset gain' }).click();
  await expect(clip).toHaveAttribute('data-gain-db', '0');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveAttribute('data-gain-db', '3');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveAttribute('data-fade-in', '48000');

  // Fades and gain persist.
  await expect(page.getByTestId('save-state')).toHaveAttribute('data-save-state', 'saved');
  await page.reload();
  await expect(page.getByTestId('clip').first()).toHaveAttribute('data-fade-in', '48000');
  await expect(page.getByTestId('clip').first()).toHaveAttribute('data-gain-db', '3');
});

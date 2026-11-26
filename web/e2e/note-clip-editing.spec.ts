import { test, expect, type Locator, type Page } from '@playwright/test';
import { createProject } from './helpers';

// ADR-0019 §3: note clips are edited in the timeline like audio clips: move
// (with their notes), trim (cropping the notes), split, duplicate, copy and
// paste, each one undo step. The timeline is 60 px/s, so at 120 BPM a beat
// is 30 px and a new note clip, a bar of four beats, is 120 px wide.

const PX_PER_BEAT = 96; // the piano roll's scale, for adding a second note
const ROW_PX = 14;

/** Presses at `x` px into the clip (negative: from its right end), drags `dx` px, and releases. */
async function dragClip(page: Page, clip: Locator, x: number, dx: number, dy = 0): Promise<void> {
  const box = (await clip.boundingBox())!;
  const from = { x: box.x + (x < 0 ? box.width + x : x), y: box.y + box.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 5 });
  await page.mouse.up();
}

/** A project with one instrument track and a note clip holding two notes: C at beat 0, E at beat 2. */
async function setup(page: Page, tracks = 1): Promise<Locator> {
  await createProject(page, 'Note clip editing');
  await page.getByTestId('empty-add-instrument').click();
  for (let i = 1; i < tracks; i++) {
    await page.getByTestId('add-track-button').click();
    await page.getByRole('menuitem', { name: /Instrument/ }).click();
  }
  await page
    .getByTestId('track-lane')
    .first()
    .dblclick({ position: { x: 20, y: 20 } });
  await expect(page.getByTestId('piano-roll')).toBeVisible();
  await page
    .getByTestId('roll-grid-area')
    .click({ position: { x: 2 * PX_PER_BEAT + 4, y: (127 - 64) * ROW_PX + ROW_PX / 2 } });
  const clips = page.locator('[data-note-clip]');
  await expect(clips).toHaveCount(1);
  await expect(clips.first()).toHaveAttribute('data-note-count', '2');
  await expect(clips.first()).toHaveCSS('width', '120px');
  // The roll covers the timeline's lanes; the edits here happen in the timeline.
  await page.getByTestId('roll-close').click();
  await expect(page.getByTestId('piano-roll')).toHaveCount(0);
  return clips;
}

test('moves a note clip with its notes, snapped, in one undo step', async ({ page }) => {
  const clips = await setup(page);
  const clip = clips.first();
  // 70 px is 2.33 beats, snapped to 2 (60 px).
  await dragClip(page, clip, 60, 70);
  await expect(clip).toHaveCSS('left', '60px');
  await expect(clip).toHaveAttribute('data-note-count', '2');
  // The notes moved with it: the roll's first note is now at beat 2.
  await clip.dblclick();
  await expect(page.getByTestId('roll-note').first()).toHaveAttribute('data-start', '2');
  await page.getByTestId('roll-close').click();

  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveCSS('left', '0px');
  await page.keyboard.press('ControlOrMeta+y');
  await expect(clip).toHaveCSS('left', '60px');

  // It survives a reload, notes and all.
  await page.waitForTimeout(700);
  await page.reload();
  await expect(page.locator('[data-note-clip]').first()).toHaveCSS('left', '60px');
});

test('moves a note clip to another instrument track', async ({ page }) => {
  const clips = await setup(page, 2);
  const lanes = page.getByTestId('track-lane');
  await expect(lanes).toHaveCount(2);
  const second = (await lanes.nth(1).boundingBox())!;
  const clip = clips.first();
  const box = (await clip.boundingBox())!;
  await dragClip(page, clip, 60, 0, second.y - (box.y - 4) + 2);
  await expect(lanes.nth(0).locator('[data-note-clip]')).toHaveCount(0);
  await expect(lanes.nth(1).locator('[data-note-clip]')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(lanes.nth(0).locator('[data-note-clip]')).toHaveCount(1);
});

test('trimming an edge crops the notes, and never removes them all', async ({ page }) => {
  const clips = await setup(page);
  const clip = clips.first();

  // Right edge in by 60 px (2 beats): the note at beat 2 starts at the new end, so it goes.
  await dragClip(page, clip, -2, -60);
  await expect(clip).toHaveCSS('width', '60px');
  await expect(clip).toHaveAttribute('data-note-count', '1');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveCSS('width', '120px');
  await expect(clip).toHaveAttribute('data-note-count', '2');

  // Left edge in by 30 px (a beat): the first note, which ends there, goes.
  await dragClip(page, clip, 2, 30);
  await expect(clip).toHaveCSS('left', '30px');
  await expect(clip).toHaveAttribute('data-note-count', '1');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clip).toHaveCSS('left', '0px');

  // Left edge past the last note: stops just short of it, keeping that note.
  await dragClip(page, clip, 2, 115);
  await expect(clip).toHaveAttribute('data-note-count', '1');
});

test('splits at the pointer, and the halves keep their notes', async ({ page }) => {
  const clips = await setup(page);
  await clips.first().click({ button: 'right', position: { x: 60, y: 20 } });
  await page.getByRole('menuitem', { name: 'Split here' }).click();
  await expect(clips).toHaveCount(2);
  await expect(clips.nth(0)).toHaveCSS('width', '60px');
  await expect(clips.nth(1)).toHaveCSS('left', '60px');
  await expect(clips.nth(0)).toHaveAttribute('data-note-count', '1');
  await expect(clips.nth(1)).toHaveAttribute('data-note-count', '1');

  await page.keyboard.press('ControlOrMeta+z');
  await expect(clips).toHaveCount(1);
  await expect(clips.first()).toHaveAttribute('data-note-count', '2');
});

test('duplicates, and copies and pastes, note clips', async ({ page }) => {
  const clips = await setup(page);
  await clips.first().click();
  await page.keyboard.press('ControlOrMeta+d');
  await expect(clips).toHaveCount(2);
  await expect(clips.nth(1)).toHaveCSS('left', '120px');
  await expect(clips.nth(1)).toHaveAttribute('data-note-count', '2');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clips).toHaveCount(1);

  await clips.first().click();
  await page.keyboard.press('ControlOrMeta+c');
  await page.keyboard.press('ControlOrMeta+v'); // at the playhead, beat 0
  await expect(clips).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clips).toHaveCount(1);

  await clips.first().click();
  await page.keyboard.press('ControlOrMeta+x');
  await expect(clips).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+v');
  await expect(clips).toHaveCount(1);
  await expect(clips.first()).toHaveAttribute('data-note-count', '2');
});

test('mutes and deletes a note clip from the keyboard', async ({ page }) => {
  const clips = await setup(page);
  await clips.first().click();
  await page.keyboard.press('m');
  await expect(clips.first()).toHaveClass(/muted/);
  await page.keyboard.press('Delete');
  await expect(clips).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(clips).toHaveCount(1);
});

import { test, expect, type Locator, type Page } from '@playwright/test';
import { createProject } from './helpers';

// M7 phase 7a.3 (docs/adr/0019): an instrument track gets note clips, and the
// piano roll edits their notes. The notes are checked through what the
// panel and the timeline report about the project model, and through a
// reload, which only keeps what autosave stored.

const PX_PER_BEAT = 96;
const ROW_PX = 14;

/** A point in the roll's grid for `pitch` at `beat`: the middle of that row. */
function at(beat: number, pitch: number) {
  return { x: beat * PX_PER_BEAT + 4, y: (127 - pitch) * ROW_PX + ROW_PX / 2 };
}

async function newNoteClip(page: Page): Promise<Locator> {
  await createProject(page, 'Piano roll');
  await page.getByTestId('empty-add-instrument').click();
  await page.getByTestId('track-lane').dblclick({ position: { x: 20, y: 20 } });
  await expect(page.getByTestId('piano-roll')).toBeVisible();
  return page.getByTestId('roll-note');
}

test('double-clicking an instrument lane makes a note clip and opens the piano roll', async ({
  page,
}) => {
  const notes = await newNoteClip(page);
  // One clip, a bar long, with its first note: middle C on the clip's first beat.
  const clip = page.locator('[data-note-clip]');
  await expect(clip).toHaveCount(1);
  await expect(clip).toHaveAttribute('data-note-count', '1');
  await expect(notes).toHaveCount(1);
  await expect(notes.first()).toHaveAttribute('data-pitch', '60');
  await expect(notes.first()).toHaveAttribute('data-start', '0');
  await expect(clip).toHaveCSS('left', '0px');
});

test('clicking the grid adds a note, which is one undo step', async ({ page }) => {
  const notes = await newNoteClip(page);
  await page.getByTestId('roll-grid-area').click({ position: at(2, 64) });
  await expect(notes).toHaveCount(2);
  const added = notes.nth(1);
  await expect(added).toHaveAttribute('data-pitch', '64');
  await expect(added).toHaveAttribute('data-start', '2');

  await page.getByTestId('undo-button').click();
  await expect(notes).toHaveCount(1);
  await page.getByTestId('redo-button').click();
  await expect(notes).toHaveCount(2);
});

test('dragging a note moves it, and its right end resizes it', async ({ page }) => {
  const notes = await newNoteClip(page);
  const grid = page.getByTestId('roll-grid-area');
  await grid.click({ position: at(2, 64) }); // a quarter-beat note at beat 2
  const note = notes.nth(1);
  await expect(note).toHaveAttribute('data-length', '0.25');

  // Move: half a beat later, two semitones up.
  const box = (await note.boundingBox())!;
  await page.mouse.move(box.x + 8, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 8 + PX_PER_BEAT / 2, box.y + box.height / 2 - 2 * ROW_PX, {
    steps: 6,
  });
  await page.mouse.up();
  await expect(note).toHaveAttribute('data-pitch', '66');
  await expect(note).toHaveAttribute('data-start', '2.5');

  // Resize: grab the last pixels of the note and pull it out a beat.
  const moved = (await note.boundingBox())!;
  await page.mouse.move(moved.x + moved.width - 2, moved.y + moved.height / 2);
  await page.mouse.down();
  await page.mouse.move(moved.x + moved.width - 2 + PX_PER_BEAT, moved.y + moved.height / 2, {
    steps: 6,
  });
  await page.mouse.up();
  await expect(note).toHaveAttribute('data-length', '1.25');

  // Each gesture was one step: two undos return the note to where it was drawn.
  await page.getByTestId('undo-button').click();
  await page.getByTestId('undo-button').click();
  await expect(notes).toHaveCount(2);
  await expect(notes.nth(1)).toHaveAttribute('data-pitch', '64');
  await expect(notes.nth(1)).toHaveAttribute('data-start', '2');
  await expect(notes.nth(1)).toHaveAttribute('data-length', '0.25');
});

test('Delete removes the selected note, and the last note takes the clip with it', async ({
  page,
}) => {
  const notes = await newNoteClip(page);
  const grid = page.getByTestId('roll-grid-area');
  await grid.click({ position: at(2, 64) });
  await expect(notes).toHaveCount(2);

  await page.keyboard.press('Delete'); // the new note is selected
  await expect(notes).toHaveCount(1);
  await expect(page.getByTestId('piano-roll')).toBeVisible();

  await grid.click({ position: at(0, 60) }); // select the first one (the clip's note)
  await page.keyboard.press('Delete');
  // An empty note clip can't exist, so the clip and the panel are gone.
  await expect(page.locator('[data-note-clip]')).toHaveCount(0);
  await expect(page.getByTestId('piano-roll')).toBeHidden();

  await page.getByTestId('undo-button').click();
  await expect(page.locator('[data-note-clip]')).toHaveCount(1);
});

test('the velocity lane sets loudness, and the notes survive a reload', async ({ page }) => {
  const notes = await newNoteClip(page);
  const bar = page.getByTestId('velocity-bar').first();
  await expect(bar).toHaveAttribute('data-velocity', '0.8');
  const box = (await bar.boundingBox())!;
  const lane = page.locator('.velocity-track');
  const laneBox = (await lane.boundingBox())!;
  // Halfway up the lane.
  await page.mouse.move(box.x + 3, laneBox.y + laneBox.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(box.x + 3, laneBox.y + laneBox.height * 0.5, { steps: 4 });
  await page.mouse.up();
  await expect(bar).toHaveAttribute('data-velocity', '0.5');

  await page.getByTestId('roll-grid-area').click({ position: at(3, 67) });
  await expect(notes).toHaveCount(2);
  await page.waitForTimeout(600); // autosave debounce (400 ms)
  await page.reload();
  await expect(page.locator('[data-note-clip]')).toHaveAttribute('data-note-count', '2');
  await page.locator('[data-note-clip]').dblclick();
  await expect(page.getByTestId('roll-note')).toHaveCount(2);
  await expect(page.getByTestId('velocity-bar').first()).toHaveAttribute('data-velocity', '0.5');
});

test('computer keys audition notes, and Z and X change octave', async ({ page }) => {
  await newNoteClip(page);
  await page.getByTestId('roll-grid-area').focus();
  const key = (pitch: number) => page.locator(`.key[data-pitch="${pitch}"]`);
  await expect(page.getByTestId('roll-octave')).toHaveText('C4');

  await page.keyboard.down('a'); // C4 = 60
  await expect(key(60)).toHaveClass(/sounding/);
  await page.keyboard.up('a');
  await expect(key(60)).not.toHaveClass(/sounding/);

  await page.keyboard.press('x');
  await expect(page.getByTestId('roll-octave')).toHaveText('C5');
  await page.keyboard.down('a'); // C5 = 72
  await expect(key(72)).toHaveClass(/sounding/);
  await page.keyboard.up('a');
  await page.keyboard.press('z');
  await page.keyboard.press('z');
  await expect(page.getByTestId('roll-octave')).toHaveText('C3');
  // S is the piano's D here, not the session's Split shortcut: no clip edit happens.
  await page.keyboard.press('s');
  await expect(page.getByTestId('roll-note')).toHaveCount(1);
});

test('an instrument track has a channel strip with a meter and an effects button', async ({
  page,
}) => {
  await newNoteClip(page);
  await expect(page.getByTestId('track-fx-button')).toBeVisible();
  await expect(page.getByTestId('mixer').locator('[role="meter"], .meter').first()).toBeVisible();
});

test('a new instrument track shows how to start, and its Keys button opens the roll', async ({
  page,
}) => {
  await createProject(page, 'Keys button');
  await page.getByTestId('empty-add-instrument').click();
  // Nothing on the track yet, so the lane says what to do.
  await expect(page.getByTestId('instrument-hint')).toBeVisible();
  await expect(page.getByTestId('piano-roll')).toHaveCount(0);

  // Keys makes a note clip at the playhead and opens the roll on it.
  const keys = page.getByTestId('track-roll-button');
  await keys.click();
  await expect(page.getByTestId('piano-roll')).toBeVisible();
  await expect(page.locator('[data-note-clip]')).toHaveCount(1);
  await expect(page.getByTestId('instrument-hint')).toHaveCount(0);
  await expect(keys).toHaveAttribute('aria-pressed', 'true');

  // Again closes it, and a third time reopens the same clip rather than adding another.
  // By keyboard: with the roll open the timeline is short, and its sticky corner covers the button.
  await keys.focus();
  await keys.press('Enter');
  await expect(page.getByTestId('piano-roll')).toHaveCount(0);
  await keys.press('Enter');
  await expect(page.getByTestId('piano-roll')).toBeVisible();
  await expect(page.locator('[data-note-clip]')).toHaveCount(1);
});

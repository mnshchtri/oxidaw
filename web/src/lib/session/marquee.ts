// Marquee selection (ADR-0016 §6): which clips a dragged rectangle
// touches. Pure, in client px, so the Timeline measures the clips it
// draws and this only compares boxes.

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The rectangle between two corners, in either order. */
export function boxBetween(a: { x: number; y: number }, b: { x: number; y: number }): Box {
  return {
    left: Math.min(a.x, b.x),
    top: Math.min(a.y, b.y),
    right: Math.max(a.x, b.x),
    bottom: Math.max(a.y, b.y),
  };
}

/** The ids of the boxes that `rect` touches, edges included, in order. */
export function touching(boxes: readonly { id: string; box: Box }[], rect: Box): string[] {
  return boxes
    .filter(
      ({ box }) =>
        box.left <= rect.right &&
        rect.left <= box.right &&
        box.top <= rect.bottom &&
        rect.top <= box.bottom,
    )
    .map((b) => b.id);
}

/** The selection a marquee makes: its clips, or with `additive` those added to `before`. */
export function marqueeSelection(
  before: readonly string[],
  hits: readonly string[],
  additive: boolean,
): string[] {
  if (!additive) return [...hits];
  return [...before, ...hits.filter((id) => !before.includes(id))];
}

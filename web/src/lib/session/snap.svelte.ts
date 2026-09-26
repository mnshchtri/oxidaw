// Snap to grid for clip moves and trims (ADR-0013 §4): on by default,
// toggled with the toolbar's Snap button or G. Holding Alt while dragging
// bypasses it. Per session, not saved.

class Snap {
  enabled = $state(true);

  toggle(): void {
    this.enabled = !this.enabled;
  }
}

export const snap = new Snap();

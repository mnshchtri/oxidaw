// What's selected in the timeline. Only clips can be selected so far;
// Delete/Backspace removes the selected clip (SessionView).

export interface ClipRef {
  trackId: string;
  clipId: string;
}

class Selection {
  clip = $state<ClipRef | null>(null);
}

export const selection = new Selection();

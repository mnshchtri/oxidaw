// Which chain the effect rack shows (ADR-0011 §6): a track's, the
// master's, or none (closed). Opened from the FX buttons on the track
// header, the channel strip and the master strip.

export type RackTarget = { kind: 'track'; trackId: string } | { kind: 'master' };

class Rack {
  target = $state<RackTarget | null>(null);

  /** Opens `target`, or closes the rack if it's already showing it. */
  toggle(target: RackTarget): void {
    this.target = this.isShowing(target) ? null : target;
  }

  isShowing(target: RackTarget): boolean {
    const current = this.target;
    if (!current || current.kind !== target.kind) return false;
    return (
      current.kind === 'master' || (target.kind === 'track' && current.trackId === target.trackId)
    );
  }

  /** The track id of the chain, `null` for the master. */
  get trackId(): string | null {
    return this.target?.kind === 'track' ? this.target.trackId : null;
  }
}

export const rack = new Rack();

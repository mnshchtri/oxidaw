// Which tracks are armed for recording (ADR-0012 §6), and which of them a
// punch take is recording over right now (ADR-0015 §3). Session-only state,
// not part of the project: reopening a session never opens the input on
// its own. Its own module so the session audio (monitoring) and the
// recording store (takes) can both read it without importing each other.

import { SvelteSet } from 'svelte/reactivity';

/** Ids of the armed audio tracks. Cleared when a session closes. */
export const armedTracks = new SvelteSet<string>();

/**
 * Ids of the tracks whose clips inside the loop region are silenced: the
 * tracks of a punch or loop recording in progress (ADR-0015 §3).
 */
export const silencedTracks = new SvelteSet<string>();

// Which tracks are armed for recording (ADR-0012 §6). Session-only state,
// not part of the project: reopening a session never opens the input on
// its own. Its own module so the session audio (monitoring) and the
// recording store (takes) can both read it without importing each other.

import { SvelteSet } from 'svelte/reactivity';

/** Ids of the armed audio tracks. Cleared when a session closes. */
export const armedTracks = new SvelteSet<string>();

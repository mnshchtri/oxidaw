import type { IconName } from '../ui/Icon.svelte';
import type { TrackKind } from '../project/model';

export const TRACK_KIND_ICONS: Record<TrackKind, IconName> = {
  audio: 'mic',
  instrument: 'piano',
  drumMachine: 'drum',
};

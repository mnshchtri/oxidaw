import { describe, expect, it } from 'vitest';
import { hubHref, parseRoute, sessionHref } from './router.svelte';

describe('parseRoute', () => {
  const id = '6f1c2a4e-8b1d-4c3e-9a57-1d2e3f4a5b6c';

  it('maps a session hash to its project id', () => {
    expect(parseRoute(sessionHref(id))).toEqual({ name: 'session', projectId: id });
  });

  it('lower-cases the id', () => {
    expect(parseRoute(`#/project/${id.toUpperCase()}`)).toEqual({ name: 'session', projectId: id });
  });

  it.each(['', '#', hubHref(), '#/project/', '#/project/not-a-uuid', `#/project/${id}/extra`])(
    'falls back to the hub for %j',
    (hash) => {
      expect(parseRoute(hash)).toEqual({ name: 'hub' });
    },
  );
});

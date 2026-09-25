// Two-route hash router (docs/adr/0008): `#/` is the project hub,
// `#/project/<id>` is a session. Hash routes need no server rewrite rules,
// so they work unchanged behind `vite preview`, oxidaw-server, or any ingress.

export type Route = { name: 'hub' } | { name: 'session'; projectId: string };

export function parseRoute(hash: string): Route {
  const match = /^#\/project\/([0-9a-fA-F-]{36})$/.exec(hash);
  return match ? { name: 'session', projectId: match[1].toLowerCase() } : { name: 'hub' };
}

export function hubHref(): string {
  return '#/';
}

export function sessionHref(projectId: string): string {
  return `#/project/${projectId}`;
}

class Router {
  route = $state<Route>(parseRoute(location.hash));

  constructor() {
    addEventListener('hashchange', () => {
      this.route = parseRoute(location.hash);
    });
  }

  go(href: string): void {
    // Setting location.hash fires `hashchange`, which updates `route`.
    location.hash = href;
  }
}

export const router = new Router();

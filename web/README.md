# Oxidaw — web

Svelte 5 + TypeScript + Vite frontend. See [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) and [`../docs/adr/0003-frontend-framework.md`](../docs/adr/0003-frontend-framework.md) for why this stack, and [`../docs/MILESTONES.md`](../docs/MILESTONES.md) for what's built vs. planned. As of M0 this is a static layout shell with no audio engine wired up.

## Scripts

| Command                | Does                                                             |
| ---------------------- | ---------------------------------------------------------------- |
| `npm run dev`          | Vite dev server                                                  |
| `npm run build`        | Production build                                                 |
| `npm run preview`      | Preview a production build                                       |
| `npm run check`        | `svelte-check` + `tsc` typecheck                                 |
| `npm run lint`         | ESLint                                                           |
| `npm run format`       | Prettier (write)                                                 |
| `npm run format:check` | Prettier (check only, used in CI)                                |
| `npm test`             | Vitest unit tests                                                |
| `npm run e2e`          | Playwright E2E (requires `npx playwright install chromium` once) |

## Running it

```sh
npm ci

npm run dev                  # dev server on http://localhost:5173

npm run build                # production build into dist/
npm run preview -- --port 4173   # serve that build on http://localhost:4173
```

Both `npm run dev` and `npm run preview` are cross-origin isolated (see below),
so the page behaves the same locally as it will in the real deployment. Open
either URL, open a project and the Engine drawer: its first line shows the
live `crossOriginIsolated` value, which should read `true`. When it doesn't,
the same line also shows above every page.

## Cross-origin isolation

`SharedArrayBuffer` — the primary UI ↔ audio-thread transport from M1 on — is
only exposed to a page served with:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

See [ADR-0002](../docs/adr/0002-main-thread-audio-thread-communication.md) and
[`ARCHITECTURE.md` §11](../docs/ARCHITECTURE.md). Where the headers come from:

| Path                                | Set by                                                         |
| ----------------------------------- | -------------------------------------------------------------- |
| `npm run dev`                       | `server.headers` in `vite.config.ts`                           |
| `npm run build` + `npm run preview` | `preview.headers` in `vite.config.ts`                          |
| Production                          | `oxidaw-server` / the ingress — see [`../deploy/`](../deploy/) |

Vite only serves the app in dev and preview, so in production the headers must
come from whatever fronts `dist/`. A reverse proxy or CDN that strips them
silently disables `SharedArrayBuffer`.

> **The production row is not live yet.** `oxidaw-server`'s header middleware
> lands at M5, and the ingress copy is an nginx `configuration-snippet`
> annotation, which ingress-nginx ignores by default from v1.9 on. A green E2E
> run proves dev and CI only — it is not evidence that a deployment is
> isolated. Tracked separately; don't read this table as a guarantee until it
> closes.

`src/lib/cross-origin-isolation.ts` is the single place that reads the
resulting browser state, and `vite.config.ts` imports the header constants from
it rather than restating them, so dev, preview and the probe cannot drift. Its
unit tests pin the header names and values to the ADR, and
`e2e/app-shell.spec.ts` asserts against the _production build_ (via
`npm run preview`) that the headers are sent and that
`self.crossOriginIsolated === true` in headless Chrome.

Caveat worth knowing before M2: COEP `require-corp` blocks any cross-origin
subresource that doesn't send `Cross-Origin-Resource-Policy`, so third-party
fonts, images, and embeds need handling when they appear.

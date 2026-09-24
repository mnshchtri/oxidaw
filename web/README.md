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

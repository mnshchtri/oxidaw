# Oxidaw

A browser-based DAW with a Rust DSP core (WASM in the browser, native for offline render/export). Status: **M0 — repo skeleton, no audio yet.**

Start here:
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — how the pieces fit together.
- [`docs/adr/`](docs/adr/) — why each major technical decision was made.
- [`docs/MILESTONES.md`](docs/MILESTONES.md) — what's built vs. planned.

## Layout

```
crates/           Rust workspace: oxidaw-dsp, oxidaw-engine, oxidaw-project,
                   oxidaw-wasm, oxidaw-render, oxidaw-server
web/               Svelte 5 + TypeScript + Vite frontend
deploy/            docker-compose (local dev), Dockerfiles, Helm chart
docs/              architecture, ADRs, DSP notes
```

## Dev quickstart

```
# Rust workspace
cargo build --workspace
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all

# Frontend
cd web && npm install
npm run dev            # dev server
npm test                # unit tests (vitest)
npm run e2e              # e2e (playwright; run `npx playwright install chromium` once)
npm run check             # typecheck

# Local backing services (Postgres, MinIO) + containerized dev server/web
docker compose -f deploy/docker-compose.yml up
```

## Working agreement

Each milestone after M0 needs explicit sign-off before implementation starts — see [`docs/MILESTONES.md`](docs/MILESTONES.md). After each milestone: tests pass, `cargo clippy -- -D warnings` clean, `cargo fmt` applied.

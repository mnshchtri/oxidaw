# Deploy

- `docker-compose.yml` — local dev: Postgres, MinIO, `oxidaw-server` (cargo watch), Vite dev server. `docker compose -f deploy/docker-compose.yml up` from the repo root.
- `Dockerfile` — production multi-stage image (build frontend → build `oxidaw-server` → minimal runtime). Build from the repo root: `docker build -f deploy/Dockerfile -t oxidaw-server .`
- `Dockerfile.dev-server`, `Dockerfile.dev-web` — dev-only images used by `docker-compose.yml`, not for production.
- `helm/oxidaw/` — Helm chart for k3s/Kubernetes. `helm lint deploy/helm/oxidaw` / `helm template deploy/helm/oxidaw` to check it; see `docs/adr/0006-backend-stack.md` for why the ingress duplicates the COOP/COEP headers that `oxidaw-server` itself sets.

M0 status: all of the above builds/lints/runs against the M0 stub server (`GET /healthz` only). Postgres/MinIO connectivity, secrets, and real endpoints land at M5 — see `../docs/MILESTONES.md`.

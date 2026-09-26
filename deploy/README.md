# Deploy

- `docker-compose.yml` — local dev: Postgres, MinIO, `oxidaw-server` (cargo watch), Vite dev server. `docker compose -f deploy/docker-compose.yml up` from the repo root.
- `Dockerfile` — production multi-stage image (build frontend → build `oxidaw-server` → minimal runtime). Build from the repo root: `docker build -f deploy/Dockerfile -t oxidaw-server .`
- `Dockerfile.dev-server`, `Dockerfile.dev-web` — dev-only images used by `docker-compose.yml`, not for production.
- `helm/oxidaw/` — Helm chart for k3s/Kubernetes. `helm lint deploy/helm/oxidaw` / `helm template deploy/helm/oxidaw` to check it; see `docs/adr/0006-backend-stack.md` for why the ingress duplicates the COOP/COEP headers that `oxidaw-server` itself sets.

## Running the server locally (M5)

`oxidaw-server` needs Postgres. The quickest way is the compose file's database with the server run by cargo:

```sh
docker compose -f deploy/docker-compose.yml up -d postgres
export DATABASE_URL=postgres://oxidaw:oxidaw@localhost:5432/oxidaw
export OXIDAW_JWT_SECRET=local-development-secret-not-for-production
cargo run -p oxidaw-server            # API on :8080, migrations run at startup
(cd web && npm run dev)               # Vite proxies /api to :8080
```

- `cargo test --workspace` needs the same `DATABASE_URL`: `oxidaw-server`'s tests use `#[sqlx::test]`, which creates a throwaway database per test.
- `OXIDAW_E2E_API=1 npx playwright test` (in `web/`, after `cargo build -p oxidaw-server`) also runs the account specs; Playwright starts the server on `127.0.0.1:18080`.
- `oxidaw-server reset-password <email>` sets a new password read from stdin and signs that account out everywhere.

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | Postgres connection string |
| `OXIDAW_JWT_SECRET` | required | Access-token signing key, at least 32 bytes |
| `OXIDAW_LISTEN` | `0.0.0.0:8080` | Listen address |
| `OXIDAW_WEB_DIR` | unset | Built web app to serve (the image sets `/app/web/dist`) |
| `OXIDAW_COOKIE_SECURE` | `true` | `false` only for plain-HTTP development away from `localhost` |
| `OXIDAW_TRUST_PROXY` | `false` | Rate-limit by `X-Forwarded-For`; only behind a proxy that overwrites it |
| `OXIDAW_LOG_FORMAT` | `text` | `json` for production logs |
| `RUST_LOG` | `info` | Log filter |

The Helm chart doesn't pass these yet; it gains Secret references in M5d. See `../docs/adr/0017-accounts-and-sync.md`.

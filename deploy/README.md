# Deploy

- `docker-compose.yml` — local dev: Postgres, MinIO, `oxidaw-server` (cargo watch), Vite dev server. `docker compose -f deploy/docker-compose.yml up` from the repo root.
- `Dockerfile` — production multi-stage image (build frontend → build `oxidaw-server` → minimal runtime). Build from the repo root: `docker build -f deploy/Dockerfile -t oxidaw-server .`
- `Dockerfile.dev-server`, `Dockerfile.dev-web` — dev-only images used by `docker-compose.yml`, not for production.
- `helm/oxidaw/` — Helm chart for k3s/Kubernetes. `helm lint deploy/helm/oxidaw` / `helm template deploy/helm/oxidaw` to check it; see `docs/adr/0006-backend-stack.md` for why the ingress duplicates the COOP/COEP headers that `oxidaw-server` itself sets.

## Running the server locally (M5)

`oxidaw-server` needs Postgres, and S3-compatible storage for imported audio (without it, accounts keep project documents only). The quickest way is the compose file's database and MinIO with the server run by cargo:

```sh
docker compose -f deploy/docker-compose.yml up -d postgres minio
export DATABASE_URL=postgres://oxidaw:oxidaw@localhost:5432/oxidaw
export OXIDAW_JWT_SECRET=local-development-secret-not-for-production
export S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY=oxidaw S3_SECRET_KEY=oxidaw12345 S3_CREATE_BUCKET=true
cargo run -p oxidaw-server            # API on :8080, migrations run at startup
(cd web && npm run dev)               # Vite proxies /api to :8080
```

- `cargo test --workspace` needs the same `DATABASE_URL`: `oxidaw-server`'s tests use `#[sqlx::test]`, which creates a throwaway database per test. The asset tests also need MinIO; they default to the compose one and create an `oxidaw-test` bucket.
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
| `S3_ENDPOINT` | unset | S3 API the server calls; unset means no audio in accounts |
| `S3_PUBLIC_ENDPOINT` | `S3_ENDPOINT` | S3 API as browsers reach it; presigned URLs are signed for this host |
| `S3_REGION` | `us-east-1` | Signing region |
| `S3_BUCKET` | `oxidaw` | Bucket for audio, under `projects/<id>/assets/<id>`, and exports, under `exports/<account>/<job>` |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | required with `S3_ENDPOINT` | Credentials |
| `S3_CREATE_BUCKET` | `false` | Create the bucket at startup if it's missing |
| `OXIDAW_QUOTA_BYTES` | `10737418240` (10 GiB) | Audio each account may store |
| `OXIDAW_EXPORT_WORKERS` | `1` (1–32) | Server-side export jobs rendered in parallel |
| `OXIDAW_EXPORT_RETENTION_DAYS` | `7` (1–365) | How long a finished export and its file are kept |
| `RUST_LOG` | `info` | Log filter |

Browsers upload and download audio straight from the bucket, so it must allow CORS `PUT` and `GET` from the app's origin (MinIO allows any origin by default).

Server-side exports (ADR-0018 §6) need the same bucket: without `S3_ENDPOINT` the server doesn't offer them, and `/api/v1/meta` says so. An export is not project audio, so it doesn't count towards `OXIDAW_QUOTA_BYTES`, and its file is removed with the job or by the retention sweep. Renders are CPU-bound and run in this process, so size `resources.limits.cpu` for `OXIDAW_EXPORT_WORKERS`.

## Helm

The chart runs `oxidaw-server` only; Postgres and the bucket are existing services it's pointed at. Credentials come from a Secret created outside the chart (`existingSecret`, default `oxidaw`), whose keys become environment variables: `DATABASE_URL`, `OXIDAW_JWT_SECRET`, and `S3_ACCESS_KEY` and `S3_SECRET_KEY` when `config.s3.endpoint` is set. Everything else is in `values.yaml` under `config`:

```sh
kubectl create secret generic oxidaw \
  --from-literal=DATABASE_URL=postgres://oxidaw:…@postgres:5432/oxidaw \
  --from-literal=OXIDAW_JWT_SECRET="$(openssl rand -base64 48)" \
  --from-literal=S3_ACCESS_KEY=… --from-literal=S3_SECRET_KEY=…
helm install oxidaw deploy/helm/oxidaw \
  --set ingress.host=daw.example.com \
  --set config.s3.endpoint=http://minio:9000 \
  --set config.s3.publicEndpoint=https://s3.example.com
```

The ingress raises ingress-nginx's 1 MiB body limit to 8 MiB for project documents (`ingress.proxyBodySize`). See `../docs/adr/0017-accounts-and-sync.md`.

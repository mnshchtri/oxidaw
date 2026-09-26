# ADR-0006: Backend — Axum + Tokio, sqlx + PostgreSQL, S3-compatible storage, JWT auth

## Status
Accepted. M5's details are in [ADR-0017](0017-accounts-and-sync.md), which confirms OIDC stays deferred and replaces compile-time `sqlx` macros with runtime queries covered by database tests.

## Context

`oxidaw-server` needs: an HTTP API (auth, projects CRUD, autosave/versioning, presigned upload URLs, presets CRUD, export job submission/status/download), later a WebSocket for collaboration/render-progress, structured logging, OpenAPI docs, and a job runner for offline export via `oxidaw-render`. This is largely pre-specified in the project brief; this ADR records *why* the specified stack is still the right 2026 choice and resolves the auth ambiguity ("OIDC/JWT") into a concrete decision.

## Options Considered

**Web framework: Axum vs. Actix-web vs. Rocket vs. warp.**
Axum chosen (matches the brief). It's Tokio-native, integrates directly with the `tower`/`tower-http` middleware ecosystem (rate limiting, tracing, CORS, compression all compose as `tower::Layer`s rather than framework-specific plugins), has a macro-free extractor-based handler model that's easier to reason about for someone newer to Rust, and remains the most broadly recommended default for new Rust HTTP services as of 2026. Actix-web is comparably fast but has its own actor-flavored runtime conventions; Rocket's ergonomics are pleasant but its release cadence and ecosystem momentum lag Axum's. Chosen: **Axum + Tokio**.

**Database access: `sqlx` vs. Diesel vs. `SeaORM`.**
`sqlx` chosen (matches the brief). Compile-time-checked queries (`query!`/`query_as!` macros validate SQL against the real schema at build time via a live DB connection or an offline query cache) catch a whole class of bugs before deploy without imposing a full ORM's abstraction and code-gen surface. Diesel's compile-time guarantees are similarly strong but its query-builder DSL has a steeper learning curve; `SeaORM` is a fuller ORM (migrations, active-record-style models) which is more machinery than this project's relatively modest schema (projects, tracks/clips/automation as JSON project documents, presets, users, render jobs) needs. Chosen: **`sqlx` + PostgreSQL**, migrations via `sqlx migrate`.

**Object storage: S3-compatible API (MinIO locally, S3/R2/etc. in production) vs. storing audio blobs in Postgres.**
Storing multi-megabyte audio files as DB rows is a well-known anti-pattern (bloats backups, defeats DB caching, no CDN-friendly range requests). Chosen: **S3-compatible object storage**, accessed via presigned URLs so large uploads/downloads go client↔storage directly rather than proxying through `oxidaw-server`. MinIO for local dev (`docker-compose`), any S3-API-compatible provider in production.

**Auth: what does "OIDC/JWT" mean concretely?**
The brief names both OIDC (a federated-identity *protocol*, i.e. "log in with an external identity provider") and JWT (a *token format*, orthogonal to how the user authenticated). These aren't mutually exclusive, but building both from day one is more than M5 needs. Chosen: **JWT is the session mechanism from M5 on** (short-lived signed access token + refresh token, validated on every request by an Axum middleware layer, `authz` checked per-resource — e.g. does this user own this project). **OIDC federation (login via an external provider) is deferred**, but the auth module is structured so it can be added later without a redesign: the JWT's claims are provider-agnostic (`sub`, `email`, issued-at/expiry), and a future OIDC login flow would simply be one more way to *obtain* a JWT (via the `openidconnect` crate, verifying the external provider's token and minting our own), alongside the initial local email/password flow. **Flagging this as a scope decision for the user to confirm at M5**, not something to silently narrow without saying so.

**API documentation:** `utoipa` for OpenAPI generation from Axum handlers/types — matches the brief and remains the standard choice for Rust+Axum OpenAPI generation as of 2026.

## Decision

- `oxidaw-server`: Axum + Tokio, `sqlx` + PostgreSQL (migrations via `sqlx migrate`), S3-compatible storage (MinIO in `docker-compose` for local dev) accessed via presigned URLs, `utoipa` for OpenAPI, `tracing` + `tracing-subscriber` (JSON output in production) for structured logging.
- Auth: local email/password → JWT (access + refresh) at M5. OIDC federation explicitly deferred, revisit with a follow-up ADR if/when a specific identity provider requirement appears (e.g. "must support Google/GitHub login" or an enterprise SSO ask).
- Export jobs (M6): a Postgres-backed job queue (a `render_jobs` table with status/claim columns, polled by a Tokio worker task within `oxidaw-server` initially) rather than introducing a separate message broker (Redis/RabbitMQ/etc.) — simplest option that fits the expected job volume for a small-scale deployment; revisit only if job throughput or multi-instance worker scaling later demands it.
- Security baseline (per the brief): input validation on every handler, upload size/type limits enforced server-side (not just client-side), file-type sniffing (don't trust the client's declared MIME type), rate limiting via `tower-http`, per-resource authorization checks on every project/preset/job endpoint, and COOP/COEP/CORP headers set on the frontend's serving path so ADR-0002's `SharedArrayBuffer` transport works by default in the primary deployment.

## Consequences

**Positive:** a well-trodden, mature 2026 Rust web stack with strong compile-time guarantees (sqlx query checking, Axum's type-safe extractors), presigned-URL uploads keep large audio files off the API server's request path, and the auth design leaves an open door to OIDC without a rewrite.

**Negative / costs:**
- Deferring OIDC means M5's auth is more limited (no "log in with Google" at launch) — an explicit, named trade-off, not an oversight; revisit if/when real users need federated login.
- A Postgres-polled job queue is simple but not infinitely scalable — acceptable for the project's current scale, documented as a known future bottleneck rather than over-engineered away preemptively.
- Presigned-URL uploads mean the object storage endpoint must be reachable directly by the client browser — a deployment/networking detail to get right in `deploy/` (covered by the Helm chart / ingress config).

## Links
Related: [ADR-0002](0002-main-thread-audio-thread-communication.md) (COOP/COEP headers this server must set), M5/M6 in the milestone plan.

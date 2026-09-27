# ADR-0017: Accounts and sync — optional accounts over a local-first app, revision-checked project uploads, presigned audio, server-side presets

## Status
Accepted (2026-09-27). Details M5 on the stack chosen in [ADR-0006](0006-backend-stack.md), and records where it deviates from it. It builds on ADR-0008 (IndexedDB documents, autosave), ADR-0009 (audio bytes in OPFS, keyed by asset id) and ADR-0011 §7 (preset format v1).

## Context

- **The app is local-first today.** Project documents autosave to IndexedDB 400 ms after an edit (ADR-0008). Imported audio and recorded takes are write-once files in OPFS at `projects/<projectId>/audio/<assetId>` (ADR-0009, ADR-0012). User presets are a second IndexedDB store (ADR-0011, 3d). All of it works with no network.
- **The public deployment is static.** Vercel serves `web/dist` with the COOP/COEP headers and has no backend. `deploy/` holds a single-image build (`oxidaw-server` serving `web/dist`), a compose file with Postgres and MinIO, and a Helm chart. None of it talks to a database yet: `oxidaw-server` is the M0 `/healthz` stub.
- **The Rust side owns the schema.** `oxidaw_project::load` migrates and validates any project document, and `load_preset` does the same for presets. The server can validate everything it stores with the same code the tests pin.
- **Documents are small, audio is large.** A project document is tens of kilobytes. A ten-minute stereo take, stored as float WAV, is about 230 MB.
- **Collaboration is M8.** Until then one person edits a project, but possibly from two browsers, or from two tabs.
- **ADR-0006 left two things to confirm at M5:** OIDC stays deferred (local email/password only), and queries are compile-time-checked `sqlx` macros.

## Options Considered

**1. What an account changes**

1. **The server becomes the only store.** Every edit goes over the network, the app stops working offline, and a recording depends on the connection. The static deployment couldn't be used at all.
2. **Accounts are optional; the browser stays the working copy.** Without an account, nothing changes. With one, a project can be *in your account*: it still autosaves to IndexedDB, and a sync loop pushes it to the server shortly after. **Chosen.** Offline editing, recording and the static deployment keep working, and the server is a copy that can be reached from another browser.

**2. Keeping two copies consistent**

1. **Last write wins.** Simple, and it silently throws away one browser's edits when two are open.
2. **Merge** (CRDT or three-way). This is M8's problem, and doing it now means doing it twice.
3. **A revision per project, checked on every upload** (optimistic concurrency). The server stores an integer revision. An upload says which revision it was based on (`If-Match`). If the server has moved on, the upload fails with 412, and the person chooses which version to keep. **Chosen.** Nothing is lost silently, and it's a few lines of SQL.

**3. Sessions and tokens**

1. **A server-side session cookie** for everything. It's simple, but cookie-authenticated API calls need CSRF protection on every endpoint.
2. **A long-lived JWT in `localStorage`.** Any XSS can read it and use it for its whole lifetime.
3. **A short-lived access JWT held in memory, plus a rotating refresh token in an `HttpOnly` cookie.** API calls send the access token as a `Bearer` header, so they can't be forged cross-site. Only the refresh and logout endpoints read the cookie, and those also require an `X-Oxidaw-Request: 1` header. A cross-origin page can only send a custom header after a CORS preflight, which this server never approves. A reload gets a new access token from the refresh cookie. **Chosen**, as ADR-0006 planned. Each refresh issues a new refresh token. Presenting one that was already used revokes its whole family, which is how a stolen token is detected.

**4. How audio gets to storage**

1. **Upload through `oxidaw-server`.** Easy to validate, but hundreds of megabytes go through the API process.
2. **Presigned URLs** (ADR-0006). The browser sends the bytes straight to S3, and then asks the server to check the result. **Chosen.** The server reads the object's size and first bytes itself before accepting it, so it doesn't rely on what the client says.

**5. Checking queries**

1. **`sqlx::query!` macros** (ADR-0006). They check SQL against a live database, or against a committed `.sqlx` cache, when compiling. Every query change needs `sqlx-cli` and a database to refresh the cache, and CI has to check that the cache is current.
2. **Runtime `sqlx::query_as` with `FromRow`, and every query run by integration tests against a real Postgres.** **Chosen.** A wrong column fails a test instead of the build. The tests are needed anyway to check authorization and conflicts, which a type check doesn't cover. This is a deviation from ADR-0006, recorded here.

**6. Error format**

1. **An ad hoc `{ "error": "..." }`.**
2. **RFC 9457 problem details** (`application/problem+json`: `type`, `title`, `status`, `detail`). **Chosen.** It's a standard, and `utoipa` can describe it once for every endpoint.

## Decision

### 1. API shape

- Everything is under `/api/v1`. JSON in and out, errors as problem details. `GET /api/v1/meta` returns `{ "version", "accounts": true }`. The web app calls it to decide whether to offer accounts. On the static deployment it gets the SPA's HTML or a 404, and the account UI stays hidden.
- **Same origin.** In production `oxidaw-server` serves `web/dist` with the COOP, COEP and CORP headers (ADR-0002), so the API needs no CORS. In development Vite proxies `/api` to `localhost:8080` (`server.proxy` and `preview.proxy`).
- **OpenAPI** is generated by `utoipa` from the handlers and types and served at `/api/v1/openapi.json`. A copy is committed at `docs/api/openapi.json`, and a test fails when it drifts (`UPDATE_OPENAPI=1` rewrites it, like the effect catalog). No Swagger UI is bundled.
- **Hardening on every route:**
  - a request body limit (1 MiB, or 8 MiB for project documents);
  - a 30 s timeout;
  - request ids in the logs;
  - panics turned into 500s (`CatchPanicLayer`);
  - `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`;
  - per-IP rate limits on the auth endpoints (`tower_governor`).
- **Logging:** `tracing`, as JSON when `OXIDAW_LOG_FORMAT=json` (production), and never logging passwords, tokens or document bodies.
- **Configuration** comes from the environment. Startup fails with a clear message if something required is missing:
  - `DATABASE_URL`;
  - `OXIDAW_JWT_SECRET` (at least 32 bytes);
  - the `S3_*` settings, from 5c.

  Migrations are embedded (`sqlx::migrate!`) and run at startup.

### 2. Accounts (phase 5a)

- **Sign-up** takes an email and a password.
  - Emails are trimmed and lowercased, and checked with a light syntax check.
  - Passwords are 10 to 128 characters, with no composition rules (NIST SP 800-63B).
  - Hashes are Argon2id with OWASP's parameters (19 MiB, 2 passes, 1 lane), hashed on a blocking thread so they don't stall the runtime.
- **Sign-in** hashes a dummy password when the email is unknown, so timing doesn't reveal whether an account exists. Sign-up does reveal it (409): without email delivery, there's no "check your inbox" flow to hide behind.
- **Access token:**
  - an HS256 JWT valid for 15 minutes, with `sub` (user id), `iat`, `exp` and `iss`;
  - validated on every request by an extractor; a handler that needs a user takes `AuthUser` as an argument;
  - the web app keeps it in memory only.
- **Refresh token:**
  - 32 random bytes, stored only as a SHA-256 hash with its family, expiry (30 days) and `used_at`;
  - sent as the cookie `oxidaw_refresh`: `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/api/v1/auth`;
  - `OXIDAW_COOKIE_SECURE=false` exists only for plain-HTTP development away from `localhost`;
  - rotated on every refresh; reusing one revokes the family. Two tabs refreshing at once would look like reuse, so the web app takes a Web Lock (`navigator.locks`) around each refresh; the second tab then sends the already-rotated cookie;
  - sign-out revokes the family and clears the cookie.
- **Endpoints:** `POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout`, and `GET /me`.
- **Web:**
  - the hub gets a Sign in / Create account panel and an account menu;
  - an API client adds the access token and refreshes it once on a 401;
  - one refresh at a time, shared by concurrent calls.
- **Not in M5:** email verification, password reset by email, OIDC and account deletion. All of them need email delivery or a provider, and neither exists yet. An operator can reset a password with `oxidaw-server reset-password <email>`, which reads the new password from stdin.

### 3. Projects in the account (phase 5b)

- **Table `projects`:** `id` (the document's UUID), `owner_id`, `name`, `doc` (`jsonb`), `revision` (`bigint`), `updated_at`, `deleted_at`.
  - Every stored document has passed `oxidaw_project::load`, so the server only holds valid, current-schema documents.
  - A document with a newer schema is refused with 422 ("update the app").
  - Another owner's project answers 404, not 403, so ids can't be probed.
- **Endpoints:**
  - `GET /projects`: summaries only;
  - `GET /projects/{id}`: document, with the revision as the `ETag`;
  - `PUT /projects/{id}`: create when absent; otherwise needs `If-Match` and answers 412 on a mismatch;
  - `DELETE /projects/{id}`.
- **Versions:** `project_versions` keeps earlier documents.
  - A snapshot is taken when an upload lands more than 10 minutes after the previous snapshot, and always before a conflict resolution overwrites or a restore replaces the document.
  - The newest 50 are kept.
  - `GET /projects/{id}/versions` lists them, and `POST /projects/{id}/versions/{n}/restore` makes one the current document at a new revision.
- **Sync in the web app:**
  - A third IndexedDB store, `sync`, keyed by project id: `{ userId, revision, dirty }` (database version 3). The Rust-owned document is unchanged.
  - An account project still autosaves to IndexedDB; `dirty` is set with it.
  - The sync loop uploads 2 s after the last save, and on `visibilitychange` to hidden.
  - A 412 opens a conflict dialog: **Keep this version** re-uploads it on top of the server's revision, after a snapshot; **Use the other version** replaces the local copy.
  - Offline, the loop waits and retries with backoff. The toolbar shows *Saved in this browser* / *Syncing* / *Synced* / *Offline* / *Conflict*.
- **Hub:**
  - When signed in, it lists the account's projects next to the browser-only ones, each with where it lives.
  - A browser-only project can be moved to the account.
  - Opening an account project that isn't in this browser downloads it.
  - Signing out uploads what's dirty and then removes the account's projects from this browser, so a shared computer doesn't keep them. If the upload fails, sign-out asks first.

### 4. Audio in the account (phase 5c)

- **Table `assets`:** `(project_id, id)`, `owner_id`, `size_bytes`, `status` (`pending` or `ready`), `created_at`. Objects are stored at `projects/<projectId>/assets/<assetId>`. There's one bucket, named by `S3_BUCKET`.
- **Upload:**
  1. `POST /projects/{id}/assets` with `{ assetId, sizeBytes }`.
     - The server checks ownership, the size limit (1 GiB per file) and the quota (`OXIDAW_QUOTA_BYTES`, 10 GiB by default, counting `ready` and `pending`).
     - It returns a presigned `PUT` valid for 15 minutes, with `Content-Length` signed in.
  2. The browser `PUT`s the OPFS file straight to storage.
  3. `POST /projects/{id}/assets/{assetId}/complete`.
     - The server `HEAD`s the object (the size must match) and reads its first 64 bytes.
     - It sniffs the format: `RIFF…WAVE`, `RF64`, `fLaC`, `OggS`, `ID3`, or an MPEG frame sync; the formats ADR-0009 decodes.
     - It then marks the asset `ready`. A mismatch deletes the object and answers 422.
- **Download:** `GET /projects/{id}/assets/{assetId}` returns `{ url }`, a presigned `GET` valid for 15 minutes. It's JSON rather than a redirect because a cross-origin redirect under COEP needs CORS anyway. The browser fetches it in CORS mode into OPFS, and decoding goes on as today. The bucket must allow CORS `GET` and `PUT` from the app's origin; MinIO allows every origin by default.
- **Sync:** before uploading a document, the loop uploads any asset it references that the server doesn't have as `ready`. Opening an account project in another browser downloads missing audio before the session publishes clips; the waveform shows a loading state.
- **Cleanup:**
  - Deleting a project deletes its objects.
  - An asset that no retained version and not the current document references is deleted by a sweep after every version pruning.
- **Client:** `aws-sdk-s3` with path-style addressing, which works against MinIO, S3 and R2.

### 5. Presets in the account (phase 5d)

- **Table `presets`:** `id`, `owner_id`, `doc` (`jsonb`, validated by `load_preset`), `updated_at`. `GET/POST /presets`, `PUT/DELETE /presets/{id}`.
- **When signed in,** the rack's *Yours* list shows the account's presets. Presets saved in this browser before signing in are listed under *This browser*, and each can be moved to the account.

### 6. Deployment

- `deploy/Dockerfile` builds the real server, which serves `web/dist`.
- `docker-compose.yml` runs Postgres, MinIO, an `mc` job that creates the bucket, and the server with a development JWT secret.
- The Helm chart takes the database URL, the JWT secret and the S3 credentials from a Secret.
- Actually hosting the backend somewhere is not part of M5. Vercel keeps serving the static app without accounts.

### 7. Testing

- **Server tests** use `#[sqlx::test]`, which creates a fresh database per test from `DATABASE_URL` and applies the migrations. They cover:
  - every endpoint's success path;
  - authorization (another user's resources are 404);
  - conflicts;
  - token rotation and reuse;
  - rate limits;
  - validation.
- **Storage tests** (5c) run against MinIO.
- **CI:** the Rust `test` job gets Postgres (and MinIO from 5c) as service containers.
- **Locally:** `docker compose -f deploy/docker-compose.yml up -d postgres minio`, then `cargo test --workspace` with the compose file's `DATABASE_URL`. `deploy/README.md` documents it.
- **E2E:** Playwright gains specs that run against a real `oxidaw-server`. They are enabled when `OXIDAW_E2E_API` is set, and the CI e2e job sets it. The existing specs don't need the server.

### 8. Delivery in four phases, one PR each

| Phase | Contents |
|---|---|
| **5a — server and accounts** | Config, pool and migrations; hardening layers; problem details; `/meta`; users, refresh tokens, register/login/refresh/logout/me; `reset-password`; OpenAPI and its committed copy; serving `web/dist`; Vite proxy; the web API client and account UI; CI Postgres. |
| **5b — projects** | Projects and versions tables and endpoints, revision checks, the `sync` store and loop, the conflict dialog, hub integration, sign-out cleanup. |
| **5c — audio** | S3 client, assets table, presigned upload/complete/download, sniffing, quota, cleanup, asset sync both ways, CI MinIO. |
| **5d — presets and deploy** | Presets endpoints and rack integration; compose, Dockerfile and Helm wired to the real config. |

Each phase ends green (fmt, clippy, all tests including the database ones, web checks, e2e), and is reported before the next one starts.

### 9. Explicitly not in scope

- OIDC login, email verification, password reset by email, and account deletion (see §2).
- Sharing a project with another account, and editing it from two places at once (M8).
- Actually hosting the backend.
- Render jobs (M6), which ADR-0006 already places in the same server.

## Consequences

**Positive**
- Nothing changes for someone who never signs in, including on the static deployment.
- The server stores only documents that the Rust schema accepts, and audio it has checked itself.
- Two browsers can't silently overwrite each other; the worst case is a choice between two versions, with the older one still in the history.
- Large audio never passes through the API process.

**Negative / costs**
- **Two copies to reason about.** "Saved" becomes "saved here" and "synced", and the toolbar has to say which.
- **No merge.** Editing the same project in two places means picking one version. M8 fixes this properly.
- **No password reset without an operator,** until there's email delivery.
- **The database is needed for `cargo test --workspace`.** Without it, the server's tests fail rather than skip, so a missing database can't pass CI by accident.
- **Queries aren't checked at compile time** (option 5); tests carry that.

## Amendments during 5a (2026-09-27)

- **Only register and login are rate limited,** not refresh and logout. Refresh runs on every page load and its 256-bit token can't be guessed, so a limit there would only sign out people reloading behind a shared address. The default is a burst of 10, then one every 6 s per client address.
- **Rate limits key on the peer address,** or on `X-Forwarded-For` when `OXIDAW_TRUST_PROXY=true`. Trusting the header without a proxy that overwrites it would let clients pick their own bucket, so it's off by default.
- **More settings:** `OXIDAW_LISTEN` (default `0.0.0.0:8080`), `OXIDAW_WEB_DIR` (unset means API only) and `OXIDAW_TRUST_PROXY`. `deploy/README.md` lists them all. `Config`'s `Debug` leaves out the secret and the database URL.
- **`jsonwebtoken` runs without its crypto backends.** The RustCrypto backend links `rsa`, which has an open advisory (RUSTSEC-2023-0071, a timing side channel) that `cargo deny` rejects. The server installs its own provider that knows only HS256, built on `hmac` and `sha2`. Validation has no leeway and requires `exp`, `iat`, `iss` and `sub`.
- **sqlx uses the system's CA roots** (`tls-rustls-ring-native-roots`), not the bundled `webpki-roots`, whose CDLA-Permissive-2.0 licence isn't on the allow list. The runtime image has the system store.
- **Every problem has `type: "about:blank"`,** so `title` is the status's reason phrase and clients branch on `status`. JSON that can't be parsed is a 400; values that fail validation are a 422.
- **The body limit is axum's `DefaultBodyLimit`** rather than tower-http's layer, so an oversized JSON body answers with a problem (413) like every other error.
- **`CORP: same-origin` is on every response,** along with COOP and COEP, so the page can load our own responses under COEP.
- **A refresh or sign-in answers with the user,** as well as the token, so the web app never needs a separate `/me` call to show who is signed in. The refresh cookie has an `Expires` matching the token's 30 days.
- **Signing out ends that browser's session only** (the token's family). A password reset ends every session of the account.
- **Refresh-token families get random v4 ids from `getrandom`,** because the workspace's `uuid` has no `v4` feature (it would reach the wasm builds). Expired tokens are deleted when their user signs in.
- **Tests insert the connection address themselves.** axum's `MockConnectInfo` only feeds axum's own extractor, and the rate limiter reads the `ConnectInfo` extension directly.
- **The Helm chart is unchanged until 5d.** The Dockerfile already sets `OXIDAW_WEB_DIR` and JSON logs, and the compose file has a development secret and points Vite's proxy at the server.

## Amendments during 5b (2026-09-27)

- **Deletes are hard deletes; there's no `deleted_at` column.** A project deleted in one browser answers 404 to the next upload from another, which then keeps it as a browser-only project instead of uploading it back. A tombstone would only matter for resurrecting deleted projects, which nothing offers. Versions go with the project (`ON DELETE CASCADE`).
- **`PUT` without `If-Match` on an existing project answers 428** (Precondition Required), not 412. The client sent no revision, so there's nothing to conflict with; it has to fetch first. `If-Match` on a project that doesn't exist answers 404. Two first uploads racing insert with `ON CONFLICT DO NOTHING`, and the loser gets 428.
- **`If-Match` takes strong tags only (`"7"`).** Weak or malformed tags answer 400.
- **`PUT ?snapshot=true` forces a snapshot** of the document being replaced. **Keep this version** uses it, so the other browser's work is in the history, not lost. A restore always snapshots the current document first, so a restore can be undone.
- **Another owner's id answers 404 on every route,** `PUT` included, whether creating or replacing.
- **Project documents may be up to 8 MiB.** The `/projects/{id}` route sets its own `DefaultBodyLimit`, which wins over the router's 1 MiB default.
- **Uploads are validated with `oxidaw_project::load` and stored as it re-serializes them,** so older documents are stored migrated. An unversioned body is a 422 ("missing schemaVersion"); a versioned one that isn't a project is a 400.
- **Summaries carry `updatedAtMs` from the document** (when it was last edited, in any browser), not the row's `updated_at`, so the hub sorts account and browser projects on the same clock. Version summaries carry `createdAtMs`.
- **Restore answers with the new revision, not the document.** The web app fetches the document when it opens the project. There's no Versions popover in the hub yet; the history is reachable through the API, and the UI for it is a follow-up.
- **The toolbar shows sync status next to the save status,** only for account projects: *Syncing…* (also while an upload waits out its 2 s delay), *Synced*, *Offline — will sync*, *Changed elsewhere* and *Sync failed*. Browser-only projects keep showing just the save status.
- **Retries back off from 5 s, doubling to 5 minutes,** and run at once on the `online` event. While a conflict is open, no uploads are made for that project.
- **Moving a project to the account is all or nothing.** If the first upload fails, the sync record is removed and the project stays browser-only.
- **Opening a project downloads it first** when it isn't in this browser, or when the account's revision is newer and this copy has no unsent changes. With unsent changes, the upload finds the conflict instead.
- **Signing out removes the account's project documents,** but imported audio stays in OPFS until 5c uploads audio. Until then, a project opened in another browser has its tracks and clips but not their sound.

## Amendments during 5c (2026-09-27)

- **No `aws-sdk-s3`: SigV4 query presigning is hand-written (`storage/sigv4.rs`, about 150 lines, tested against AWS's published example), and requests go through `reqwest` with rustls and ring.** Only five operations are needed, and the SDK brings hundreds of crates plus an `aws-lc` C build. The server presigns its own requests too (`HEAD`, a ranged `GET`, `DELETE`, and the bucket check), valid for 60 s, so there's one signing path. Path-style addressing, as planned. reqwest's certificate verifier brings `webpki-root-certs` (Mozilla's CA list, CDLA-Permissive-2.0), allowed in `deny.toml` for that crate only.
- **Storage is optional.** Without `S3_ENDPOINT`, the asset routes answer 503, `/meta` reports `audio: false`, and the web app syncs documents only; audio stays in the browser, and signing out keeps any audio the account doesn't have.
- **`S3_PUBLIC_ENDPOINT`** gives the host browsers use for presigned URLs, since the signature covers the host. In compose the server reaches `minio:9000` while browsers reach `localhost:9000`.
- **`S3_CREATE_BUCKET=true` creates the bucket at startup,** replacing a compose `mc` job; the server always checks the bucket exists before listening.
- **Compose, CI and the tests use `cgr.dev/chainguard/minio`.** MinIO no longer publishes images on Docker Hub. CI starts it with `docker run`, since service containers can't take the `server` command. The asset tests default to the compose MinIO and an `oxidaw-test` bucket, and give every test fresh project and asset ids, since the bucket is shared.
- **Status codes:** over the quota is 507 (Insufficient Storage) with the bytes needed and left; empty files and files over 1 GiB are 422; `complete` before anything was uploaded is 409. A file that fails the check is deleted with its row, so the next attempt starts over. The quota counts pending uploads, locking the user's row so two uploads can't both fit into the same space. Asking again for an asset that's ready answers `{status: "ready"}` without a URL.
- **Order of uploads:** for a project already in the account, audio goes before the document, as planned. A project new to the account is the exception: `assets` references `projects`, so its document goes first and its audio follows in the same sync. The sync record lists the asset ids the account has, so each file is sent once; records from 5b have none and send everything once.
- **Downloads happen on demand, in the decode Worker.** Opening a project loads each asset from OPFS as before. When the file is missing, the session asks sync for a URL (`GET …/assets/{id}`), and the Worker fetches it, stores it in OPFS and decodes it. Audio the account doesn't have yet (the other browser hasn't finished uploading) shows the usual missing-file error until the project is reopened.
- **The sweep has a one-day grace period.** It runs after a snapshot is taken (that's when versions get pruned) and after a restore. It deletes only assets older than a day, so audio uploaded just before the document that references it isn't swept.
- **Failed uploads show why.** A refused upload (507, 422) sets *Sync failed*, and the server's detail is the status's tooltip. The change stays unsent until the next save or sign-in.
- **Signing out deletes the account's projects' audio from OPFS** along with their documents, when the account has all of it.

## Amendments during 5d (2026-09-27)

- **No `POST /presets`: `PUT /presets/{id}` creates or replaces** (201 or 200), under the id the browser gave the preset. Moving a preset from the browser keeps its id, and a retried save can't make a duplicate. Another account's id answers 404, as everywhere.
- **Presets have no revisions; the last save wins.** A preset is a few hundred bytes, edited from one menu, and a lost rename costs little. An account keeps at most 500 presets (422 beyond that). Presets are validated with `load_preset` and stored with defaults filled in, as the app loads them.
- **The account's presets aren't cached in the browser.** Signed in, the rack's menus fetch *Yours* when they open, and saving, renaming or deleting one needs the server; a failure shows in the menu. Presets only this browser has are listed under *This browser*, each with **Move**, and can still be applied, renamed and deleted there. Slot menus list both.
- **The Helm chart takes credentials from a Secret created outside it** (`existingSecret`, loaded with `envFrom`, so its keys are the variable names), and everything else from `values.yaml` under `config`. It doesn't install Postgres or MinIO: they're existing services it's pointed at, since hosting is out of scope (§9). `config.trustProxy` defaults to true, since the chart's ingress-nginx sets `X-Forwarded-For` to the client address rather than appending.
- **The ingress raises ingress-nginx's 1 MiB body limit to 8 MiB** (`ingress.proxyBodySize`), which project documents need. Audio doesn't pass through it.
- **The Dockerfile and compose needed no changes in 5d:** the image already builds the real server and serves `web/dist`, and 5c wired compose to MinIO.

## Links
- [ADR-0006](0006-backend-stack.md): the stack; this ADR confirms OIDC stays deferred and replaces compile-time query checking.
- [ADR-0008](0008-project-sessions-local-persistence.md): local persistence, which stays the working copy.
- [ADR-0009](0009-audio-tracks.md): OPFS asset storage and the decodable formats.
- [ADR-0011](0011-effects.md) §7: the preset format.
- RFC 9457 (problem details), NIST SP 800-63B (passwords), OWASP Password Storage Cheat Sheet (Argon2id parameters).

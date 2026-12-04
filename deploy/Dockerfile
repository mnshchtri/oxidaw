# Production image: builds the web frontend and oxidaw-server, then serves
# both from a single minimal runtime image. oxidaw-server serves the built
# frontend directly (tower-http ServeDir + COOP/COEP middleware) rather than
# a separate nginx/frontend container, per docs/adr/0006-backend-stack.md —
# one origin avoids CORS/COEP complications between frontend and API.
#
# Since M5a the server serves web/dist (OXIDAW_WEB_DIR below), runs its
# embedded migrations at startup and needs DATABASE_URL and
# OXIDAW_JWT_SECRET at run time (ADR-0017 §6); it exits with a message
# naming whichever is missing. The Helm chart gains them as Secret
# references in M5d.

# ---- Stage 1: build the frontend ----
FROM node:22-slim AS web-builder
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
# `prebuild` renders ../docs into the docs site (web/scripts/build-docs.mjs),
# so the repository's docs/ has to sit next to /web.
COPY docs/ /docs/
RUN npm run build

# ---- Stage 2: build oxidaw-server (release) ----
FROM rust:1-slim-bookworm AS rust-builder
WORKDIR /workspace
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY vendor/ vendor/
RUN cargo build --release -p oxidaw-server

# ---- Stage 3: minimal runtime ----
# distroless/cc-debian12 ships glibc + libgcc + ca-certificates but no shell,
# package manager, or general-purpose Debian userland (no perl/ncurses/util-linux)
# — the Trivy CVEs those packages carry don't apply because the packages
# aren't in the image, not because they've been patched. Trade-off: no shell,
# so `docker exec -it` debugging is out; use `kubectl debug`/ephemeral
# containers instead. Ships its own non-root "nonroot" user (UID 65532).
FROM gcr.io/distroless/cc-debian12 AS runtime
WORKDIR /app
COPY --from=rust-builder /workspace/target/release/oxidaw-server ./oxidaw-server
COPY --from=web-builder /web/dist ./web/dist
USER nonroot
EXPOSE 8080
ENV RUST_LOG=info \
    OXIDAW_WEB_DIR=/app/web/dist \
    OXIDAW_LOG_FORMAT=json
ENTRYPOINT ["./oxidaw-server"]

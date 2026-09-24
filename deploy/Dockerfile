# Production image: builds the web frontend and oxidaw-server, then serves
# both from a single minimal runtime image. oxidaw-server serves the built
# frontend directly (tower-http ServeDir + COOP/COEP middleware) rather than
# a separate nginx/frontend container, per docs/adr/0006-backend-stack.md —
# one origin avoids CORS/COEP complications between frontend and API.
#
# M0 note: `oxidaw-server` currently only has a /healthz route (see
# crates/oxidaw-server/src/main.rs) — it does not yet serve web/dist or talk
# to Postgres/MinIO. That wiring lands at M5. This Dockerfile is written
# against the *target* M5 shape so it doesn't need reworking later; until
# then `docker build` here produces a runnable-but-minimal image.

# ---- Stage 1: build the frontend ----
FROM node:22-slim AS web-builder
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ---- Stage 2: build oxidaw-server (release) ----
FROM rust:1-slim-bookworm AS rust-builder
WORKDIR /workspace
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
RUN cargo build --release -p oxidaw-server

# ---- Stage 3: minimal runtime ----
FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --shell /usr/sbin/nologin oxidaw
WORKDIR /app
COPY --from=rust-builder /workspace/target/release/oxidaw-server ./oxidaw-server
COPY --from=web-builder /web/dist ./web/dist
USER oxidaw
EXPOSE 8080
ENV RUST_LOG=info
ENTRYPOINT ["./oxidaw-server"]

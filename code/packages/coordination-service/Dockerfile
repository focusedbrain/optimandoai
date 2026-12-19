# Production Docker image for wrdesk.com Coordination Service
# Deterministic Node 22 build. The relay has no native modules: its store is PostgreSQL (pg, pure
# JavaScript).
# Build from repo root: podman build -t coordination-test -f packages/coordination-service/Dockerfile .
#
# Everything the build fetches is pinned: the base image by digest (below), pnpm by version and
# SHA-512 (package.json packageManager, checked by corepack), the npm packages by pnpm-lock.yaml
# (--frozen-lockfile, integrity hashes, no install scripts). Nothing comes from apt.
# hostctl (relay role) builds it on the relay host and runs it as uid 51249 on the host's network,
# where the firewall lets that uid send nothing but loopback.
#
# Base image pinned by digest (the multi-architecture index of node:22-bookworm-slim, Node 22.24.0,
# image of 2026-12-09). To move it: pull the tag, read the index digest with
# `podman image inspect node:22-bookworm-slim --format '{{.RepoDigests}}'`, replace both FROM lines.

FROM docker.io/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS builder
WORKDIR /build

# Copy workspace manifests first (no node_modules, no dist — .dockerignore excludes them)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/ingestion-core/ packages/ingestion-core/
COPY packages/coordination-service/ packages/coordination-service/

# Install exactly the committed lockfile (a lockfile out of step with package.json fails the
# build), only the relay and what it depends on, without lifecycle scripts (the root postinstall
# only prepares desktop/Electron binaries).
RUN corepack enable pnpm \
  && pnpm install --frozen-lockfile --ignore-scripts --filter @repo/coordination-service... \
  && pnpm --filter @repo/ingestion-core build \
  && pnpm --filter @repo/coordination-service build

FROM docker.io/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# A fixed uid: the relay host's firewall refuses every outbound packet of uid 51249 except loopback.
# No init process: the relay handles SIGTERM itself and starts no child processes.
RUN groupadd -g 51249 beap && useradd -u 51249 -g beap -M -d /app -s /usr/sbin/nologin beap

WORKDIR /app

COPY --from=builder /build/package.json /build/pnpm-lock.yaml /build/pnpm-workspace.yaml ./
COPY --from=builder /build/packages/ packages/
COPY --from=builder /build/node_modules/ node_modules/

# Build stamp reported by /health (set by the deployment).
ARG WRDESK_BUILD_COMMIT=unknown
ARG WRDESK_BUILD_TIME=unknown
ENV WRDESK_BUILD_COMMIT=${WRDESK_BUILD_COMMIT}
ENV WRDESK_BUILD_TIME=${WRDESK_BUILD_TIME}

ENV COORD_PORT=51249
ENV COORD_HOST=0.0.0.0
# The relay's store is PostgreSQL: COORD_PG_* and the password file come from the deployment
# (hostctl, relay role), never from the image. Without them the relay refuses to start.
# The routing key file (decision D-A: e-mail fingerprints), a podman secret too. Without it the
# relay refuses to start.
ENV COORD_ROUTING_KEY_FILE=/run/secrets/coord_routing_keys

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "const p=process.env.COORD_PORT||51249;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

EXPOSE 51249

USER 51249:51249

CMD ["node", "packages/coordination-service/dist/index.js"]

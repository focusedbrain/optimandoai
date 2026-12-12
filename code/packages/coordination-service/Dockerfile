# Production Docker image for wrdesk.com Coordination Service
# Deterministic Node 22 build — native modules compile inside container.
# Build from repo root: podman build -t coordination-test -f packages/coordination-service/Dockerfile .
#
# Base image pinned by digest (the multi-architecture index of node:22-bookworm-slim, Node 22.24.0,
# image of 2026-12-09). To move it: pull the tag, read the index digest with
# `podman image inspect node:22-bookworm-slim --format '{{.RepoDigests}}'`, replace both FROM lines.

FROM docker.io/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS builder
WORKDIR /build

# Build tools for the native SQLite driver (better-sqlite3-multiple-ciphers, compiled from its
# bundled SQLite3 Multiple Ciphers sources for this image's Node ABI)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

# Copy workspace manifests first (no node_modules, no dist — .dockerignore excludes them)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/ingestion-core/ packages/ingestion-core/
COPY packages/coordination-service/ packages/coordination-service/

# Install exactly the committed lockfile (a lockfile out of step with package.json fails the
# build), only the relay and what it depends on, without lifecycle scripts (the root postinstall
# only prepares desktop/Electron binaries); then compile the relay's one native module, the cipher
# driver, for the container Node ABI.
RUN corepack enable pnpm \
  && pnpm install --frozen-lockfile --ignore-scripts --filter @repo/coordination-service... \
  && DRIVER_DIR="$(cd packages/coordination-service && node -p "require('path').dirname(require.resolve('better-sqlite3-multiple-ciphers/package.json'))")" \
  && (cd "$DRIVER_DIR" && npm run build-release -- --nodedir=/usr/local) \
  && pnpm --filter @repo/ingestion-core build \
  && pnpm --filter @repo/coordination-service build

# The image must encrypt at rest: open a database with a key through the relay's own module and
# check the file on disk is not plain SQLite. A driver that cannot encrypt fails the build.
RUN node --input-type=module -e "\
  const c = await import('/build/packages/coordination-service/dist/storageCrypto.js'); \
  const { randomBytes } = await import('node:crypto'); \
  const p = '/tmp/enc-check.db'; \
  const db = c.openEncryptedRelayDb(p, randomBytes(32)); \
  db.exec('CREATE TABLE t(x)'); db.prepare('INSERT INTO t VALUES (1)').run(); db.pragma('wal_checkpoint(TRUNCATE)'); db.close(); \
  if (!c.isEncryptedDatabaseFile(p)) { console.error('cipher driver does not encrypt'); process.exit(1) } \
  console.log('[build] ' + c.RELAY_SQLITE_DRIVER + ' encrypts at rest')" \
  && rm -f /tmp/enc-check.db*

FROM docker.io/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

RUN apt-get update && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*

RUN groupadd -r beap && useradd -r -g beap -d /app -s /sbin/nologin beap

WORKDIR /app

COPY --from=builder /build/package.json /build/pnpm-lock.yaml /build/pnpm-workspace.yaml ./
COPY --from=builder /build/packages/ packages/
COPY --from=builder /build/node_modules/ node_modules/

RUN mkdir -p /data && chown -R beap:beap /data
VOLUME ["/data"]

# Build stamp reported by /health (set by scripts/ops/deploy-podman.sh).
ARG WRDESK_BUILD_COMMIT=unknown
ARG WRDESK_BUILD_TIME=unknown
ENV WRDESK_BUILD_COMMIT=${WRDESK_BUILD_COMMIT}
ENV WRDESK_BUILD_TIME=${WRDESK_BUILD_TIME}

ENV COORD_PORT=51249
ENV COORD_HOST=0.0.0.0
ENV COORD_DB_PATH=/data/coordination.db
# The database key: a podman secret mounted read-only for the relay user (deploy-podman.sh).
# Not in the image. Without it the relay refuses to start.
ENV COORD_DB_KEY_FILE=/run/secrets/coord_db_key
# The routing key file (decision D-A: e-mail fingerprints), a podman secret too. Without it the
# relay refuses to start.
ENV COORD_ROUTING_KEY_FILE=/run/secrets/coord_routing_keys

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "const p=process.env.COORD_PORT||51249;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

EXPOSE 51249

USER beap

ENTRYPOINT ["tini", "--"]
CMD ["node", "packages/coordination-service/dist/index.js"]

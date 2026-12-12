# Linux Compatibility — Coordination Service

## Overview

The coordination relay is built for deterministic, Linux-compatible deployment. It has no native modules: its store is PostgreSQL (see `POSTGRES.md`), reached through the `pg` driver, which is plain JavaScript. Production runs are provisioned by hostctl (`scripts/ops/hostctl`, relay role), not by this container.

---

## Node Version Pinning

- **Version**: Node 22 LTS
- **Source**: `.nvmrc` at repo root
- **Docker**: `node:22-bookworm-slim`

Use the same Node version locally and in CI to avoid ABI mismatches:

```bash
nvm use   # or: nvm install 22
```

---

## Container Build

### Prerequisites

- Podman or Docker
- Build from **repo root** (not `packages/coordination-service`)

### Build Command

```bash
# From repo root
podman build -t coordination-test -f packages/coordination-service/Dockerfile .
```

### What Happens

1. **Builder stage**: Copies workspace manifests and package source (no host `node_modules` or `dist`)
2. **pnpm install**: Runs inside container
3. **pnpm build**: Builds ingestion-core and coordination-service
4. **Runtime stage**: Copies only built artifacts and node_modules

### .dockerignore

Host artifacts are excluded so they never enter the container:

- `node_modules` — host modules would cause ABI mismatch
- `dist` — build happens inside container
- `.git` — not needed at runtime

---

## Runtime

### Start Container

The relay needs its PostgreSQL settings (`COORD_PG_*`, at least `COORD_PG_PASSWORD_FILE` as a
mounted secret file) and its routing key file (`COORD_ROUTING_KEY_FILE`); without them it refuses to
start. See `POSTGRES.md` for the variables.

### Environment

| Variable | Default | Description |
|----------|---------|-------------|
| `COORD_PORT` | 51249 | HTTP listen port |
| `COORD_HOST` | 0.0.0.0 | Bind address |
| `COORD_PG_HOST`, `COORD_PG_PORT`, `COORD_PG_DATABASE`, `COORD_PG_USER` | 127.0.0.1, 5432, relay, relay_app | The database (see `POSTGRES.md`) |
| `COORD_PG_PASSWORD_FILE` | — (required) | Password file, readable by its owner only |

### Health Check

```bash
curl http://localhost:51249/health
```

Returns 200 when storage, JWKS, and event loop are healthy.

---

## Verification

| Check | Command |
|-------|---------|
| Node version | `podman run coordination-test node -p "process.version"` |
| Health | `curl http://localhost:51249/health` |

---

## Local Development (Linux)

```bash
nvm use
pnpm install
pnpm build
# needs a PostgreSQL set up as in POSTGRES.md; COORD_PG_* and COORD_ROUTING_KEY_FILE set
COORD_PORT=51249 node packages/coordination-service/dist/index.js
```

---

## Troubleshooting

### "NODE_MODULE_VERSION mismatch"

- **Cause**: Host-compiled native modules copied into container, or Node version mismatch.
- **Fix**: Ensure `.dockerignore` excludes `node_modules` and `dist`. Rebuild image.

### Relay exits immediately

- **Cause**: missing PostgreSQL settings or routing key file, a setting of the removed SQLite store
  (`COORD_STORE=sqlite`, `COORD_DB_PATH`, `COORD_DB_KEY_FILE`), or the database is not reachable.
- **Fix**: the first line of the log names the setting; see `POSTGRES.md`.

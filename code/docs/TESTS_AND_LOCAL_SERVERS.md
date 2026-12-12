# Running the tests and the local servers

All commands run from `code/`.

## Why Electron's Node

`better-sqlite3` is a native module. The desktop app's `postinstall` builds it for
Electron's ABI, and the workspace hoists a single copy into `code/node_modules`.
Plain `node` cannot load that binary (`NODE_MODULE_VERSION` mismatch), so under plain
Node every database-backed test of the app fails or skips itself. (The relay,
`coordination-service`, has no native module: its store is PostgreSQL.)

## Tests

| Command | Runs under | Notes |
|---|---|---|
| `pnpm test` | Electron's Node (`ELECTRON_RUN_AS_NODE=1`) | Default. Watch mode in a terminal, a single run in CI. Database-backed suites run. |
| `pnpm test run` | Electron's Node | Single run. |
| `pnpm test run <path>` | Electron's Node | Single file or folder. |
| `pnpm test:node` | plain Node | The old behaviour; database suites fail or skip. |
| `pnpm test:native-db` | Electron's Node | Older helper for a fixed list of files. |
| `pnpm test:precommit` | Electron's Node | Short, reliable subset (about 1,100 tests, a few seconds). Run by the pre-commit hook. Needs neither PostgreSQL nor podman. |
| `pnpm test:relay` | Electron's Node, inside the test PostgreSQL | The relay suite: every test of `coordination-service`, the contract suite and the rig tests that start a real relay (handshake, delivery, Host AI). |
| `pnpm test:relay-contract` | Electron's Node, inside the test PostgreSQL | The relay's required set only (contract suite and the same rig tests). |
| `pnpm test:full` | Electron's Node, inside the test PostgreSQL | The full suite. Use this for full-suite comparisons (`scripts/vitest-failing-list.cjs`). |

`pnpm test` is `scripts/vitest-electron.cjs`; all arguments go to vitest. It first
checks that `better-sqlite3` loads under Electron and prints a warning with the fix
(`pnpm --filter ./apps/electron-vite-project run rebuild:native`) if it does not.

The pre-commit hook (`.husky/pre-commit`) runs `pnpm test:precommit`, not the full suite: the
full suite still has known stale failures. The subset covers config, the local API, security,
the mail safety switch, sealed storage, ingestion-core, shared and the extension policy and
WebMCP gates. Keep it free of failing or slow files; run `pnpm test:full` before larger changes.

The relay keeps its state in PostgreSQL, its only store, so every test that starts a relay needs a
PostgreSQL. `pnpm test:relay`, `test:relay-contract` and `test:full` run their tests inside
`scripts/relay-pg-testdb.cjs`, which starts a throwaway PostgreSQL container (the pinned image, on
127.0.0.1:55432, data in tmpfs). They need podman running (`podman machine start` on Windows); without
it they stop with one line saying what to start. Those tests are not in the pre-commit subset: a
change to the relay, the handshake or Host AI is checked with `pnpm test:relay`. Run outside the
wrapper (`pnpm test run`), the relay's tests fail with a line asking for it.

Some suites need built packages: `pnpm test:prepare` builds `ingestion-core` and
`coordination-service` first.

## coordination-service

The coordination service is the only relay. The earlier standalone relay
(`packages/relay-server`) has been removed.

The relay's store is PostgreSQL; it refuses to start without its PostgreSQL settings
(`COORD_PG_*`, see `packages/coordination-service/POSTGRES.md`) and its routing key file
(`COORD_ROUTING_KEY_FILE`).

### A. The LAN relay for two machines

```
pnpm session:start
```

Builds and starts the relay on port 51249 with its store in a local PostgreSQL container
(`scripts/session/relayPostgres.cjs`: the pinned image on 127.0.0.1:55433, data kept in the volume
`wrdesk-relay-pg-dev-data`, schema set up as the provisioning tool does). Needs podman running.

### B. Inside this checkout, against a PostgreSQL of your own

```
pnpm start:coordination-service
```

This builds `ingestion-core` and the server, then runs `dist/index.js` under Electron's Node via
`scripts/electron-node.cjs`. Set up the database as described in `POSTGRES.md` and configure the
relay with the `COORD_*` variables (`COORD_PORT`, `COORD_HOST`, `COORD_PG_*`,
`COORD_ROUTING_KEY_FILE`, `COORD_OIDC_ISSUER`, …). The relay has no native module, so plain Node
runs `dist/index.js` as well.

### C. Container images

`packages/coordination-service/Dockerfile` builds an image with its own Node 22 (pinned by
digest). Build it from `code/`: `docker build -f packages/coordination-service/Dockerfile .`. The
production relay is not deployed from this image: hostctl (`scripts/ops/hostctl`, relay role) provisions it.

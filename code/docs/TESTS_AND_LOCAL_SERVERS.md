# Running the tests and the local servers

All commands run from `code/`.

## Why Electron's Node

`better-sqlite3` is a native module. The desktop app's `postinstall` builds it for
Electron's ABI, and the workspace hoists a single copy into `code/node_modules`.
Plain `node` cannot load that binary (`NODE_MODULE_VERSION` mismatch), so under plain
Node every database-backed test fails or skips itself, and `relay-server` /
`coordination-service` fail at start-up.

## Tests

| Command | Runs under | Notes |
|---|---|---|
| `pnpm test` | Electron's Node (`ELECTRON_RUN_AS_NODE=1`) | Default. Watch mode in a terminal, a single run in CI. Database-backed suites run. |
| `pnpm test run` | Electron's Node | Single run. |
| `pnpm test run <path>` | Electron's Node | Single file or folder. |
| `pnpm test:node` | plain Node | The old behaviour; database suites fail or skip. |
| `pnpm test:native-db` | Electron's Node | Older helper for a fixed list of files. |
| `pnpm test:precommit` | Electron's Node | Short, reliable subset (about 1,100 tests, a few seconds). Run by the pre-commit hook. |

`pnpm test` is `scripts/vitest-electron.cjs`; all arguments go to vitest. It first
checks that `better-sqlite3` loads under Electron and prints a warning with the fix
(`pnpm --filter ./apps/electron-vite-project run rebuild:native`) if it does not.

The pre-commit hook (`.husky/pre-commit`) runs `pnpm test:precommit`, not the full suite: the
full suite still has known stale failures. The subset covers config, the local API, security,
the mail safety switch, sealed storage, ingestion-core, shared and the extension policy and
WebMCP gates. Keep it free of failing or slow files; run `pnpm test run` before larger changes.

Some suites need built packages: `pnpm test:prepare` builds `ingestion-core` and
`coordination-service` first.

## relay-server and coordination-service

### A. Inside this checkout (Electron's Node, no extra install)

```
pnpm start:relay-server
pnpm start:coordination-service
```

Each builds `ingestion-core` and the server, then runs `dist/index.js` under Electron's
Node via `scripts/electron-node.cjs`. Configure with the usual variables, for example:

```
RELAY_PORT=51871 RELAY_BIND_ADDRESS=127.0.0.1 RELAY_AUTH_SECRET=<test value> RELAY_DB_PATH=./relay-dev.db pnpm start:relay-server
COORD_PORT=51872 COORD_HOST=127.0.0.1 COORD_DB_PATH=./coord-dev.db pnpm start:coordination-service
```

(PowerShell: set `$env:RELAY_PORT = '51871'` etc. first.)

### B. Outside Electron (plain Node, standalone folder)

This gives each server its own `node_modules` with a `better-sqlite3` built for plain
Node. It does not touch the checkout's Electron build.

```
pnpm --filter @repo/ingestion-core run build
pnpm --filter @repo/relay-server run build
pnpm --filter @repo/relay-server deploy --legacy --prod --ignore-scripts ../relay-standalone
cd ../relay-standalone/node_modules/better-sqlite3
node ../prebuild-install/bin.js --runtime node
cd ../..
RELAY_PORT=51871 RELAY_BIND_ADDRESS=127.0.0.1 RELAY_AUTH_SECRET=<test value> node dist/index.js
```

For `coordination-service`, replace `relay-server` with `coordination-service` and use the
`COORD_*` variables (`COORD_PORT`, `COORD_HOST`, `COORD_DB_PATH`, `COORD_OIDC_ISSUER`, …).

Keep `--ignore-scripts` on the `deploy` command. Without it, pnpm also runs the
workspace root `postinstall`, which tries to replace the **checkout's**
`node_modules/better-sqlite3` binary with a plain-Node build. That breaks the desktop
app and `pnpm test` until `rebuild:native` is run again.

`prebuild-install` downloads the prebuilt binary for the running Node version. If no
prebuilt binary exists for that version, build it with `npx node-gyp rebuild --release` in the
same folder. That needs a C++ toolchain.

### C. Container images

`packages/relay-server/Dockerfile` and `packages/coordination-service/Dockerfile` build
images with their own Node 20 and their own `better-sqlite3`. Build them from `code/`, for example
`docker build -f packages/relay-server/Dockerfile .`.

#!/usr/bin/env node
/**
 * Run vitest under Electron's embedded Node (ELECTRON_RUN_AS_NODE=1).
 *
 * WHY: the hoisted `better-sqlite3` is built for Electron's ABI (the app's
 * postinstall rebuilds it), so under plain `node` every database-backed suite
 * either fails to load the binding or skips itself. Under Electron's Node the
 * same binary loads, so those suites run by default.
 *
 * Usage (all arguments go straight to vitest):
 *   pnpm test                      # watch mode in a TTY, single run in CI
 *   pnpm test run                  # single run
 *   pnpm test run path/to/file.test.ts
 *   pnpm test:node                 # the old behaviour: vitest under plain Node
 */
const { spawnSync } = require('node:child_process')
const path = require('node:path')

const root = path.resolve(__dirname, '..')

let electronBin
try {
  // From plain Node, require('electron') returns the path of the Electron executable.
  electronBin = require('electron')
} catch (e) {
  console.error('[vitest-electron] Electron is not installed (require("electron") failed): ' + e.message)
  console.error('[vitest-electron] Run `pnpm install`, or use `pnpm test:node` to run under plain Node.')
  process.exit(1)
}
if (typeof electronBin !== 'string') {
  console.error('[vitest-electron] require("electron") did not return an executable path; are we already inside Electron?')
  process.exit(1)
}

const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }

// Preflight: tell the user early if a native database binding does not load under Electron.
// better-sqlite3-multiple-ciphers is the app's driver; stock better-sqlite3 is used by test fixtures.
for (const mod of ['better-sqlite3-multiple-ciphers', 'better-sqlite3']) {
  const probe = spawnSync(electronBin, ['-e', `require(${JSON.stringify(mod)})(':memory:').close()`], {
    cwd: root,
    env,
    encoding: 'utf8',
  })
  if (probe.status !== 0) {
    const first = String(probe.stderr || probe.stdout || '').split('\n').find((l) => l.trim()) || 'unknown error'
    console.warn(`[vitest-electron] WARNING: ${mod} does not load under Electron: ` + first.trim())
    console.warn('[vitest-electron] Database-backed suites will fail or skip. Fix with:')
    console.warn('[vitest-electron]   pnpm --filter ./apps/electron-vite-project run rebuild:native')
  }
}

const vitestEntry = path.join(path.dirname(require.resolve('vitest/package.json', { paths: [root] })), 'vitest.mjs')
const res = spawnSync(electronBin, [vitestEntry, ...process.argv.slice(2)], {
  stdio: 'inherit',
  cwd: process.cwd(),
  env,
})
if (res.error) {
  console.error('[vitest-electron] Failed to start Electron: ' + res.error.message)
  process.exit(1)
}
process.exit(res.status == null ? 1 : res.status)

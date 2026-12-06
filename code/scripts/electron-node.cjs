#!/usr/bin/env node
/**
 * Run a Node script under Electron's embedded Node (ELECTRON_RUN_AS_NODE=1).
 *
 * Use this for workspace servers (relay-server, coordination-service) inside this
 * checkout: the hoisted better-sqlite3 is built for Electron's ABI and does not load
 * under plain `node`. See docs/TESTS_AND_LOCAL_SERVERS.md.
 *
 *   node scripts/electron-node.cjs packages/relay-server/dist/index.js
 */
const { spawnSync } = require('node:child_process')

const [script, ...rest] = process.argv.slice(2)
if (!script) {
  console.error('usage: node scripts/electron-node.cjs <script.js> [args...]')
  process.exit(2)
}
const electronBin = require('electron')
const res = spawnSync(electronBin, [script, ...rest], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
})
if (res.error) {
  console.error('[electron-node] Failed to start Electron: ' + res.error.message)
  process.exit(1)
}
process.exit(res.status == null ? 1 : res.status)

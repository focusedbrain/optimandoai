#!/usr/bin/env node
/**
 * Point WR Desk at a coordination relay (test infrastructure; invoked by scripts/session/lib.cjs,
 * also usable by hand).
 *
 * The handshake ledger is encrypted with a key wrapped by the OS (safeStorage), which a script
 * outside the app cannot unwrap. So this worker no longer opens the database: it writes
 * `p2p-config.pending.json` (relay URLs only, no secrets) next to the ledger. The app applies the
 * file the next time it opens the ledger (after login) and then deletes it
 * (electron/main/p2p/pendingP2pConfig.ts).
 *
 * Usage: configure-coordination-worker.cjs <ledger-db-path> <coord_url> <ws_url>
 */
const fs = require('node:fs')
const path = require('node:path')

const PENDING_FILE = 'p2p-config.pending.json'

function checkUrl(value, protocols, label) {
  let u
  try {
    u = new URL(value)
  } catch {
    throw new Error(`${label} is not a URL: ${value}`)
  }
  if (!protocols.includes(u.protocol)) throw new Error(`${label} must use ${protocols.join(' or ')}: ${value}`)
}

function main() {
  const dbPath = process.argv[2]
  const coordinationUrl = process.argv[3]
  const coordinationWsUrl = process.argv[4]
  if (!dbPath || !coordinationUrl || !coordinationWsUrl) {
    console.error('usage: configure-coordination-worker.cjs <ledger-db-path> <coord_url> <ws_url>')
    process.exit(2)
  }
  checkUrl(coordinationUrl, ['http:', 'https:'], 'coord_url')
  checkUrl(coordinationWsUrl, ['ws:', 'wss:'], 'ws_url')
  const dir = path.dirname(path.resolve(dbPath))
  fs.mkdirSync(dir, { recursive: true })
  const target = path.join(dir, PENDING_FILE)
  const tmp = `${target}.tmp-${process.pid}`
  fs.writeFileSync(
    tmp,
    JSON.stringify({ coordination_url: coordinationUrl, coordination_ws_url: coordinationWsUrl }, null, 2) + '\n',
    { mode: 0o600 },
  )
  fs.renameSync(tmp, target)
  process.stdout.write('ok')
}

try {
  main()
} catch (err) {
  console.error(err?.message || String(err))
  process.exit(1)
}

#!/usr/bin/env node
/**
 * Relay wire contract check (S3.3).
 *
 *   node scripts/relay-wire-contract.cjs check
 *   node scripts/relay-wire-contract.cjs accept --reason "<why>"
 *
 * packages/ingestion-core/src/relayWireContract.lock.json records the wire contract version, a hash
 * of every file that defines the contract, and a hash of the contract tests. `check` (run by
 * packages/ingestion-core/__tests__/relayWireContract.lock.test.ts in the pre-commit set) fails when:
 *   - a contract file changed and the version did not (decide: raise the version, or record that the
 *     wire contract did not change with `accept --reason`), or
 *   - the version changed and the contract tests did not.
 * `accept` applies the same two rules and then writes the lock. It never changes code.
 */
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const LOCK = 'packages/ingestion-core/src/relayWireContract.lock.json'
const VERSION_FILE = 'packages/ingestion-core/src/relayWireContract.ts'
const CONTRACT_TESTS_DIR = 'packages/coordination-service/__tests__/contract'

/** Files that define routes, fields, error codes, frames and limits a relay client sees. */
const CONTRACT_FILES = [
  VERSION_FILE,
  'packages/coordination-service/src/server.ts',
  'packages/coordination-service/src/wsManager.ts',
  'packages/coordination-service/src/auth.ts',
  'packages/coordination-service/src/rateLimiter.ts',
  'packages/coordination-service/src/health.ts',
  'packages/coordination-service/src/p2pSignal.ts',
  'packages/coordination-service/src/handshakeRegistry.ts',
  'packages/coordination-service/src/pairingCodeRegistry.ts',
  'packages/coordination-service/src/config.ts',
]

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n')
const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex')

function currentVersion() {
  const m = /export const RELAY_WIRE_CONTRACT_VERSION = (\d+)/.exec(read(VERSION_FILE))
  if (!m) throw new Error(`${VERSION_FILE}: RELAY_WIRE_CONTRACT_VERSION not found`)
  return Number(m[1])
}

function contractTestsHash() {
  const dir = path.join(ROOT, CONTRACT_TESTS_DIR)
  const names = fs.readdirSync(dir).filter((n) => fs.statSync(path.join(dir, n)).isFile()).sort()
  return sha(names.map((n) => `${n}\n${sha(read(`${CONTRACT_TESTS_DIR}/${n}`))}`).join('\n'))
}

function snapshot() {
  return {
    version: currentVersion(),
    files: Object.fromEntries(CONTRACT_FILES.map((f) => [f, sha(read(f))])),
    contract_tests: contractTestsHash(),
  }
}

function readLock() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, LOCK), 'utf8'))
}

/** Problems between the lock and the tree, per the two S3.3 rules. Empty: in step. */
function compare(lock, now) {
  const changed = CONTRACT_FILES.filter((f) => lock.files?.[f] !== now.files[f])
  const problems = []
  if (now.version === lock.version) {
    if (changed.length) {
      problems.push(
        `wire contract files changed without a change of RELAY_WIRE_CONTRACT_VERSION (${now.version}): ` +
          `${changed.join(', ')}. If a route, field, error code or limit changed, raise the version in ` +
          `${VERSION_FILE} and update the contract tests; if not, record that decision with ` +
          `node scripts/relay-wire-contract.cjs accept --reason "<why the wire contract is unchanged>".`,
      )
    }
    if (now.contract_tests !== lock.contract_tests && !changed.length) {
      problems.push(
        `the contract tests changed (version ${now.version}); record the change with ` +
          `node scripts/relay-wire-contract.cjs accept --reason "<what the tests now pin>".`,
      )
    }
  } else if (now.contract_tests === lock.contract_tests) {
    problems.push(
      `RELAY_WIRE_CONTRACT_VERSION changed from ${lock.version} to ${now.version} without an update of ` +
        `the contract tests in ${CONTRACT_TESTS_DIR}.`,
    )
  } else {
    problems.push(
      `RELAY_WIRE_CONTRACT_VERSION changed from ${lock.version} to ${now.version}; record it with ` +
        `node scripts/relay-wire-contract.cjs accept --reason "<what changed on the wire>".`,
    )
  }
  return problems
}

function check() {
  return compare(readLock(), snapshot())
}

function accept(reason) {
  if (!reason || !reason.trim()) throw new Error('accept needs --reason "<why>"')
  const now = snapshot()
  let lock = null
  try {
    lock = readLock()
  } catch {
    /* first lock */
  }
  if (lock && now.version !== lock.version && now.contract_tests === lock.contract_tests) {
    throw new Error(`refused: the version changed from ${lock.version} to ${now.version} but the contract tests did not`)
  }
  const out = { ...now, decision: { reason: reason.trim(), version: now.version } }
  fs.writeFileSync(path.join(ROOT, LOCK), JSON.stringify(out, null, 2) + '\n')
  return out
}

module.exports = { check, accept, snapshot, compare, CONTRACT_FILES, LOCK }

if (require.main === module) {
  const [cmd = 'check', ...rest] = process.argv.slice(2)
  try {
    if (cmd === 'check') {
      const problems = check()
      if (problems.length) {
        for (const p of problems) console.error(`relay wire contract: ${p}`)
        process.exitCode = 1
      } else {
        console.log(`relay wire contract: version ${currentVersion()}, in step with ${LOCK}`)
      }
    } else if (cmd === 'accept') {
      const i = rest.indexOf('--reason')
      const out = accept(i >= 0 ? rest[i + 1] : '')
      console.log(`relay wire contract: lock written for version ${out.version}`)
    } else {
      console.error('usage: relay-wire-contract.cjs check | accept --reason "<why>"')
      process.exitCode = 2
    }
  } catch (e) {
    console.error(`relay wire contract: ${e.message}`)
    process.exitCode = 1
  }
}

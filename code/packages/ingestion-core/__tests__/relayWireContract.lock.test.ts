/**
 * S3.3: the relay wire contract check is part of the pre-commit set (packages/ingestion-core).
 * It fails when a file that defines the wire contract changed without a version change, and when the
 * version changed without an update of the contract tests. See scripts/relay-wire-contract.cjs.
 */
import { describe, test, expect } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RELAY_WIRE_CONTRACT_VERSION, relayWireContractMismatchMessage, relayWireContractSupported } from '../src/relayWireContract'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const tool = require(path.resolve(here, '../../../scripts/relay-wire-contract.cjs')) as {
  check(): string[]
  snapshot(): { version: number; files: Record<string, string>; contract_tests: string }
  compare(lock: unknown, now: unknown): string[]
}

describe('relay wire contract lock', () => {
  test('the tree is in step with relayWireContract.lock.json', () => {
    expect(tool.check()).toEqual([])
  })

  test('a contract file change without a version change fails', () => {
    const now = tool.snapshot()
    const lock = { ...now, files: { ...now.files, 'packages/coordination-service/src/server.ts': 'x' } }
    expect(tool.compare(lock, now).join('\n')).toMatch(/changed without a change of RELAY_WIRE_CONTRACT_VERSION/)
  })

  test('a version change without a contract test update fails', () => {
    const now = tool.snapshot()
    const lock = { ...now, version: now.version - 1 }
    expect(tool.compare(lock, now).join('\n')).toMatch(/without an update of the contract tests/)
  })
})

describe('relay wire contract support', () => {
  test('this build supports its own version, and an unversioned relay as version 1', () => {
    expect(relayWireContractSupported(RELAY_WIRE_CONTRACT_VERSION)).toBe(true)
    expect(relayWireContractSupported(undefined)).toBe(true)
    expect(relayWireContractSupported(RELAY_WIRE_CONTRACT_VERSION + 1)).toBe(false)
    expect(relayWireContractSupported('1')).toBe(false)
  })

  test('the mismatch message names both versions and which side must be updated', () => {
    expect(relayWireContractMismatchMessage(0, [1])).toBe(
      'The coordination relay speaks wire contract version 0; this app supports version 1. ' +
        'The relay has to be updated before handshakes, messages and Host AI work over it.',
    )
    expect(relayWireContractMismatchMessage(2, [1])).toMatch(/version 2; this app supports version 1\. This app has to be updated/)
  })
})

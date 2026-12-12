import { afterEach, describe, expect, it, vi } from 'vitest'
import { InternalInferenceErrorCode } from '../errors'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  _resetHostAiPairingStateStoreForTests,
  HOST_AI_LEDGER_ASYMMETRIC_RETRY_MS,
  hostAiPairingListBlock,
  pruneHostAiPairingStateToActiveHandshakes,
  recordHostAiLedgerAsymmetric,
  recordHostAiReciprocalCapabilitiesSuccess,
} from '../hostAiPairingStateStore'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/host-ai-pairing-test' } }))
vi.mock('fs', async (orig) => {
  const real = await orig<typeof import('fs')>()
  return { ...real, default: { ...real, writeFileSync: () => {}, existsSync: () => false } }
})

describe('hostAiPairingStateStore', () => {
  afterEach(() => {
    _resetHostAiPairingStateStoreForTests()
  })

  it('B: after ledger asymmetric, list gate blocks for the retry window', () => {
    const hid = 'hs-asy'
    const host = 'host-device-1'
    recordHostAiLedgerAsymmetric(hid, host)
    const b = hostAiPairingListBlock(hid, host)
    expect(b.block).toBe(true)
    if (b.block) {
      expect(b.code).toBe(InternalInferenceErrorCode.HOST_AI_LEDGER_ASYMMETRIC)
    }
  })

  it('reciprocal success clears terminal', () => {
    const hid = 'hs-ok'
    const host = 'host-device-2'
    recordHostAiLedgerAsymmetric(hid, host)
    expect(hostAiPairingListBlock(hid, host).block).toBe(true)
    recordHostAiReciprocalCapabilitiesSuccess(hid, host)
    expect(hostAiPairingListBlock(hid, host).block).toBe(false)
  })

  it('after the retry window one probe is allowed again (a locked or closed Host ledger recovers without re-pairing)', () => {
    const hid = 'hs-retry'
    const host = 'host-device-3'
    const t0 = Date.now()
    recordHostAiLedgerAsymmetric(hid, host)
    expect(hostAiPairingListBlock(hid, host, t0 + HOST_AI_LEDGER_ASYMMETRIC_RETRY_MS - 1000).block).toBe(true)
    expect(hostAiPairingListBlock(hid, host, t0 + HOST_AI_LEDGER_ASYMMETRIC_RETRY_MS + 1000).block).toBe(false)
  })

  it('state of a handshake that is no longer ACTIVE is dropped; active handshakes keep theirs', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    recordHostAiLedgerAsymmetric('hs-gone', 'host-a')
    recordHostAiLedgerAsymmetric('hs-active', 'host-b')
    expect(pruneHostAiPairingStateToActiveHandshakes(['hs-active'])).toEqual(['hs-gone'])
    expect(hostAiPairingListBlock('hs-gone', 'host-a').block).toBe(false)
    expect(hostAiPairingListBlock('hs-active', 'host-b').block).toBe(true)
    vi.restoreAllMocks()
  })

  it('the Host AI target list prunes the state against the ACTIVE internal handshakes', () => {
    const src = readFileSync(join(__dirname, '..', 'listInferenceTargets.ts'), 'utf8')
    expect(src).toMatch(/pruneHostAiPairingStateToActiveHandshakes\(listActiveInternalHandshakesForHostAi\(db\)/)
  })
})

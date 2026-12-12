/**
 * Phase-1 item 8 — revoke → delivery refused → re-pair restores, proven with TWO
 * real handshake instances (separate sqlite DBs) over a REAL local coordination
 * relay (no mocks, no relay.wrdesk.com).
 *
 * What this proves end-to-end (handshake v4: every capsule is a signed wire):
 *   1. A NORMAL cross-principal handshake reaches ACTIVE on both DBs → the live
 *      send gate (`diagnoseHandshakeInactive`) reports ACTIVE (delivery allowed).
 *   2. The acceptor revokes (real `handshake.initiateRevocation` RPC) → his record is
 *      REVOKED and a signed v4 revoke is queued for the peer; carried over the relay,
 *      it verifies against Bob's pinned key set and flips the initiator to REVOKED.
 *   3. The send gate now REFUSES on both sides (state REVOKED, not ACTIVE).
 *   4. After deleting the terminal REVOKED record and re-pairing, a NEW handshake
 *      reaches ACTIVE and the send gate allows delivery again.
 *
 * Run under Electron's Node ABI: `pnpm test:native-db <thisFile>`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'

import { startRelayHarness, type RelayHarness } from './rig/coordinationRelayHarness'
import { deleteHandshakeRecord, getHandshakeRecord } from '../db'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from './connectOfferConsentTestKit'
import { _resetEmailSendFn } from '../emailTransport'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import { diagnoseHandshakeInactive } from '../enforcement'
import { buildTestSession } from '../sessionFactory'
import { HandshakeState } from '../types'
import type { SSOSession } from '../types'
import { formActiveV4, makeRigDb, rigIngest, rigLastStored, rigRelayPost } from './v4RigHelpers'

const ALICE = 'revalice'
const BOB = 'revbob'
const ALICE_TOKEN = `test-${ALICE}-pro`
const BOB_TOKEN = `test-${BOB}-pro`

function session(user: string): SSOSession {
  return buildTestSession({ wrdesk_user_id: user, sub: user, email: `${user}@dev.test` })
}

describe('revoke → refused → re-pair (two real instances, real relay)', () => {
  let relay: RelayHarness

  beforeAll(async () => {
    relay = await startRelayHarness()
  })

  afterAll(async () => {
    if (relay) await relay.dispose()
  })

  beforeEach(async () => {
    await relay.resetState()
    _resetEmailSendFn()
    // Phase 4 [IX.3.1]: inbound initiates stage a Connect offer; the accept RPC consents.
    installInMemoryConnectOffers()
  })

  afterEach(() => {
    uninstallInMemoryConnectOffers()
    _resetSSOSessionProvider()
  })

  it('refuses delivery after revoke and restores it after re-pair', async () => {
    const alice = session(ALICE)
    const bob = session(BOB)
    const aliceDb = makeRigDb()
    const bobDb = makeRigDb()
    const now = new Date()
    const pair = { relay, alice, bob, aliceToken: ALICE_TOKEN, bobToken: BOB_TOKEN, aliceDb, bobDb }

    // 1. Pair to ACTIVE → send gate allows on both sides.
    const { hsId } = await formActiveV4(pair)
    expect(diagnoseHandshakeInactive(aliceDb, hsId, now).active).toBe(true)
    expect(diagnoseHandshakeInactive(bobDb, hsId, now).active).toBe(true)

    // 2a. Bob revokes locally via the real production path; the signed revoke is queued for
    //     Alice (the queue needs a target; the direct attempt fails, the relay carries it below).
    bobDb.prepare('UPDATE handshakes SET p2p_endpoint = ? WHERE handshake_id = ?').run('http://127.0.0.1:9/beap/ingest', hsId)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('down', { status: 503 }))
    try {
      setSSOSessionProvider(() => bob)
      const rev = (await handleHandshakeRPC('handshake.initiateRevocation', { handshakeId: hsId }, bobDb)) as any
      expect(rev.success).toBe(true)
      expect(rev.peer_notified, JSON.stringify(rev)).toBe(true)
    } finally {
      fetchSpy.mockRestore()
    }
    expect(getHandshakeRecord(bobDb, hsId)!.state).toBe(HandshakeState.REVOKED)
    const bobDiag = diagnoseHandshakeInactive(bobDb, hsId, now)
    expect(bobDiag.active).toBe(false)
    expect((bobDiag as { reason: string }).reason).toContain('REVOKED')

    const row = bobDb
      .prepare('SELECT capsule_json FROM outbound_capsule_queue WHERE handshake_id = ? ORDER BY id DESC LIMIT 1')
      .get(hsId) as { capsule_json: string }
    const revokeWire = JSON.parse(row.capsule_json)
    expect(revokeWire.capsule_type).toBe('revoke')
    expect(Object.keys(revokeWire).sort()).toEqual(['capsule_type', 'core', 'sig'])

    // 2b. The relay carries the signed revoke to Alice, who verifies it → REVOKED.
    expect([200, 202]).toContain(await rigRelayPost(relay, revokeWire, BOB_TOKEN))
    const aliceRevoke = await rigIngest((await rigLastStored(relay, hsId))!, aliceDb, alice)
    expect(aliceRevoke.success, JSON.stringify(aliceRevoke.handshake_result ?? aliceRevoke)).toBe(true)
    expect(getHandshakeRecord(aliceDb, hsId)!.state).toBe(HandshakeState.REVOKED)

    // 3. Delivery refused on both sides.
    const aliceDiag = diagnoseHandshakeInactive(aliceDb, hsId, now)
    expect(aliceDiag.active).toBe(false)
    expect((aliceDiag as { reason: string }).reason).toContain('REVOKED')

    // 4. Re-pair: delete the terminal REVOKED record on both sides, then run a fresh
    //    pairing for the SAME two parties → a NEW handshake reaches ACTIVE → allowed.
    expect(deleteHandshakeRecord(aliceDb, hsId).success).toBe(true)
    expect(deleteHandshakeRecord(bobDb, hsId).success).toBe(true)

    const repair = await formActiveV4(pair)
    expect(repair.hsId).not.toBe(hsId)
    expect(diagnoseHandshakeInactive(aliceDb, repair.hsId, now).active).toBe(true)
    expect(diagnoseHandshakeInactive(bobDb, repair.hsId, now).active).toBe(true)
  })
})

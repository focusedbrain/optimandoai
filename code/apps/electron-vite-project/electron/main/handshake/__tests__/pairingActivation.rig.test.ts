/**
 * Phase-1 items 1 + 3 (partial) — pairing → ACTIVE and capsule transport, proven
 * with TWO real handshake instances (separate sqlite DBs, separate identities)
 * against a REAL local coordination relay (no mocks, no relay.wrdesk.com).
 *
 * What this proves (handshake v4: every capsule is a signed {capsule_type, core, sig} wire):
 *   - A NORMAL cross-principal handshake reaches ACTIVE on BOTH instances after
 *     the accept + bilateral context_sync round-trip, with correct roles and the
 *     peer's hybrid key sets pinned — where the post-initiate capsules (accept,
 *     context_sync) are carried over the real relay rather than handed directly
 *     to the pipeline.
 *   - The same capsule delivered over two relay transports — live WS push (200)
 *     and stored-then-pulled (202) — is byte-identical to the signed wire, i.e.
 *     transport does not mutate the signed capsule.
 *
 * The direct-P2P-HTTP transport and the same-principal/internal device-routed
 * variants need two OS processes (separate orchestrator instance ids); those are
 * covered by the cross-machine runbook. See rig/README.md for the boundary.
 *
 * Run under Electron's Node ABI: `pnpm test:native-db <thisFile>`.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import WebSocket from 'ws'

import { startRelayHarness, type RelayHarness } from './rig/coordinationRelayHarness'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from './connectOfferConsentTestKit'
import { _resetEmailSendFn } from '../emailTransport'
import { _resetSSOSessionProvider } from '../ipc'
import { getHandshakeRecord } from '../db'
import { buildTestSession } from '../sessionFactory'
import { coreHashV4 } from '../coreV4'
import { HandshakeState } from '../types'
import type { SSOSession } from '../types'
import { formActiveV4, initiateAndAcceptV4, makeRigDb, rigLastStored, rigRelayPost } from './v4RigHelpers'

const ALICE = 'aliceuser'
const BOB = 'bobuser'
const ALICE_TOKEN = `test-${ALICE}-pro`
const BOB_TOKEN = `test-${BOB}-pro`

function session(user: string): SSOSession {
  return buildTestSession({ wrdesk_user_id: user, sub: user, email: `${user}@dev.test` })
}

describe('pairing → ACTIVE over a real relay (two real instances)', () => {
  let relay: RelayHarness

  beforeAll(async () => {
    relay = await startRelayHarness()
  })

  afterAll(async () => {
    if (relay) await relay.dispose()
  })

  // Phase 4 [IX.3.1]: inbound initiates stage a Connect offer; the accept RPC consents.
  beforeEach(async () => {
    await relay.resetState()
    _resetEmailSendFn()
    installInMemoryConnectOffers()
  })
  afterEach(() => {
    uninstallInMemoryConnectOffers()
    _resetSSOSessionProvider()
  })

  it('reaches ACTIVE on both instances with accept + context_sync carried by the relay', async () => {
    const alice = session(ALICE)
    const bob = session(BOB)
    const aliceDb = makeRigDb()
    const bobDb = makeRigDb()

    // initiate is mailed (cross-principal initiates do not relay); accept and both
    // context_syncs are carried over the REAL relay (asserted step by step in the helper).
    const { hsId, initiateWire, acceptWire, aliceCs, bobCs, alicePins, bobPins } = await formActiveV4({
      relay, alice, bob, aliceToken: ALICE_TOKEN, bobToken: BOB_TOKEN, aliceDb, bobDb,
    })

    // Each side's context_sync continues its own chain from its first-contact core.
    expect(aliceCs.seq).toBe(1)
    expect(aliceCs.wire.core.prev_core_hash).toBe(coreHashV4(initiateWire.core))
    expect(bobCs.seq).toBe(1)
    expect(bobCs.wire.core.prev_core_hash).toBe(coreHashV4(acceptWire.core))

    // Ledger state correct on both instances: roles, and each side pins the peer's key sets.
    const aliceRow = getHandshakeRecord(aliceDb, hsId)!
    const bobRow = getHandshakeRecord(bobDb, hsId)!
    expect(aliceRow.state).toBe(HandshakeState.ACTIVE)
    expect(bobRow.state).toBe(HandshakeState.ACTIVE)
    expect(aliceRow.local_role).toBe('initiator')
    expect(bobRow.local_role).toBe('acceptor')
    expect(alicePins.peer_sig_kid).toBe(acceptWire.core.sig_kid)
    expect(bobPins.peer_sig_kid).toBe(initiateWire.core.sig_kid)
    expect(alicePins.peer_kem_kid).toBe(bobPins.local_kem_kid)
    expect(bobPins.peer_kem_kid).toBe(alicePins.local_kem_kid)
  })

  it('same capsule is byte-identical over WS-live push (200) and store-pull (202)', async () => {
    const alice = session(ALICE)
    const bob = session(BOB)
    const { hsId, acceptWire } = await initiateAndAcceptV4({
      relay, alice, bob, aliceToken: ALICE_TOKEN, aliceDb: makeRigDb(), bobDb: makeRigDb(),
    })
    const register = () =>
      relay.request('POST', '/beap/register-handshake', {
        auth: ALICE_TOKEN,
        contentType: 'application/json',
        body: JSON.stringify({ handshake_id: hsId, initiator_user_id: ALICE, acceptor_user_id: BOB, initiator_email: alice.email, acceptor_email: bob.email }),
      })

    // (a) Live: the recipient (alice) is online via WS → expect 200 + pushed capsule.
    const wsCapsule: any = await new Promise((resolve, reject) => {
      const ws = new WebSocket(relay.wsUrl(), { headers: { Authorization: `Bearer ${ALICE_TOKEN}` } })
      const timer = setTimeout(() => { ws.close(); reject(new Error('no WS push')) }, 4000)
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString())
        if (msg.type === 'capsule') {
          clearTimeout(timer)
          ws.close()
          resolve(msg.capsule)
        }
      })
      ws.on('open', async () => {
        const status = await rigRelayPost(relay, acceptWire, BOB_TOKEN)
        expect(status).toBe(200) // recipient online → live push
      })
      ws.on('error', reject)
    })
    expect(wsCapsule).toEqual(acceptWire)

    // (b) Stored: no WS → 202 + identical capsule retrievable from the store.
    await relay.resetState()
    expect((await register()).status).toBe(200)
    expect(await rigRelayPost(relay, acceptWire, BOB_TOKEN)).toBe(202)
    const storedJson = (await rigLastStored(relay, hsId))!
    const stored = JSON.parse(storedJson)

    // Identical signed wire across both transports (same core hash, same signatures).
    expect(stored).toEqual(acceptWire)
    expect(stored).toEqual(wsCapsule)
    expect(coreHashV4(stored.core)).toBe(coreHashV4(wsCapsule.core))
    expect(stored.sig).toEqual(wsCapsule.sig)
  })
})

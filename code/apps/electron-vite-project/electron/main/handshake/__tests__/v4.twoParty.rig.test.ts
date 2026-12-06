/**
 * Handshake v4 end to end (step 7b; the kernel of the step-17 E2E test): two real instances
 * (separate SQLite databases and identities) and the REAL coordination relay in-process.
 *
 *   Alice  handshake.initiate RPC → signed v4 initiate (mailed; captured here)
 *   Bob    ingest → staged offer → handshake.accept RPC (consent, pins Alice) → signed v4 accept
 *   relay  carries the accept and both context_syncs byte-for-byte; reads routing from the core
 *   Alice  ingests the accept (pins Bob, binds the initiate hash), both sides reach ACTIVE
 *
 * Negative cases on the same instances: a context_sync signed by a third key set with Alice's
 * kid, a replayed context_sync, and a refresh that skips a link of the sender's chain.
 *
 * Run under Electron's Node ABI (node scripts/vitest-electron.cjs run <thisFile>).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'

import { startRelayHarness, type RelayHarness } from './rig/coordinationRelayHarness'
import { migrateHandshakeTables, getHandshakeRecord } from '../db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { handleIngestionRPC } from '../../ingestion/ipc'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from './connectOfferConsentTestKit'
import { setEmailSendFn, _resetEmailSendFn } from '../emailTransport'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import { buildContextSyncCapsule, buildRefreshCapsule } from '../capsuleBuilder'
import { buildTestSession } from '../sessionFactory'
import { getHandshakePins } from '../peerKeyPins'
import { commitSentV4, emitHandshakeV4 } from '../outboundV4'
import { createHandshakeHybridKeys } from '../hybridKeyStore'
import { buildWireV4, coreHashV4 } from '../coreV4'
import { MOCK_EXTENSION_X25519_PUBLIC_B64 } from './mockKeypair'
import { HandshakeState } from '../types'
import type { SSOSession } from '../types'

const ALICE = 'aliceuser'
const BOB = 'bobuser'
const ALICE_TOKEN = `test-${ALICE}-pro`
const BOB_TOKEN = `test-${BOB}-pro`

const session = (u: string): SSOSession => buildTestSession({ wrdesk_user_id: u, sub: u, email: `${u}@dev.test` })

function makeDb(): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

function ingest(json: string, db: any, as: SSOSession, channel = 'relay:test') {
  return handleIngestionRPC(
    'ingestion.ingest',
    { rawInput: { body: json, mime_type: 'application/vnd.beap+json' }, sourceType: 'email', transportMeta: { channel_id: channel } },
    db,
    as,
  )
}

describe('handshake v4 between two instances over the real relay', () => {
  let relay: RelayHarness
  const mailed: Array<{ to: string; body: string }> = []

  beforeAll(async () => {
    relay = await startRelayHarness()
  })
  afterAll(async () => {
    if (relay) await relay.dispose()
  })

  beforeEach(() => {
    relay.resetState()
    installInMemoryConnectOffers()
    mailed.length = 0
    _resetEmailSendFn()
    setEmailSendFn(
      vi.fn().mockImplementation(async (_acct: string, payload: any) => {
        mailed.push({ to: payload.to[0], body: payload.bodyText })
        return { success: true, messageId: `m${mailed.length}` }
      }),
    )
  })
  afterEach(() => {
    uninstallInMemoryConnectOffers()
    _resetSSOSessionProvider()
  })

  async function relayPost(capsule: unknown, token: string): Promise<number> {
    const res = await relay.request('POST', '/beap/capsule', { auth: token, contentType: 'application/json', body: JSON.stringify(capsule) })
    if (res.status >= 400) console.log('[V4-RIG] relayPost', res.status, res.body.slice(0, 300))
    return res.status
  }
  function lastStored(handshakeId: string): string | undefined {
    const row = relay
      .db()
      .prepare('SELECT capsule_json FROM coordination_capsules WHERE handshake_id = ? ORDER BY received_at DESC, rowid DESC LIMIT 1')
      .get(handshakeId) as { capsule_json: string } | undefined
    return row?.capsule_json
  }

  /** Context sync from `who` on its own chain, as tryEnqueueContextSync builds it. */
  function contextSync(db: any, who: SSOSession, peer: SSOSession, hsId: string) {
    const rec = getHandshakeRecord(db, hsId)!
    const flat = buildContextSyncCapsule(who, {
      handshake_id: hsId,
      counterpartyUserId: peer.wrdesk_user_id,
      counterpartyEmail: peer.email,
      last_seq_sent: rec.last_seq_sent ?? 0,
      last_seq_received: rec.last_seq_received ?? 0,
      last_capsule_hash_received: rec.last_capsule_hash_received,
      context_blocks: [],
      local_public_key: rec.local_public_key!,
      local_private_key: rec.local_private_key!,
    })
    return emitHandshakeV4(db, flat)
  }

  it('initiate → accept → bilateral context_sync reaches ACTIVE with pinned hybrid keys', async () => {
    const alice = session(ALICE)
    const bob = session(BOB)
    const aliceDb = makeDb()
    const bobDb = makeDb()

    // ── Alice initiates (RPC). Only the signed v4 wire is mailed. ──
    setSSOSessionProvider(() => alice)
    const init = (await handleHandshakeRPC(
      'handshake.initiate',
      { receiverUserId: BOB, receiverEmail: bob.email, fromAccountId: 'acct-a' },
      aliceDb,
    )) as any
    expect(init.success, JSON.stringify(init)).toBe(true)
    const hsId: string = init.handshake_id
    expect(mailed).toHaveLength(1)
    const initiateWire = JSON.parse(mailed[0].body)
    expect(Object.keys(initiateWire).sort()).toEqual(['capsule_type', 'core', 'sig'])
    expect(initiateWire.core.version).toBe(4)
    expect(JSON.stringify(initiateWire)).not.toMatch(/sender_signature|capsule_hash|wr_canonical_v3/)
    const alicePins0 = getHandshakePins(aliceDb, hsId)!
    expect(alicePins0.local_sig_kid).toBe(initiateWire.core.sig_kid)
    expect(alicePins0.initiate_core_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(getHandshakeRecord(aliceDb, hsId)!.last_capsule_hash_sent).toBe(alicePins0.initiate_core_hash)

    const reg = await relay.request('POST', '/beap/register-handshake', {
      auth: ALICE_TOKEN,
      contentType: 'application/json',
      body: JSON.stringify({ handshake_id: hsId, initiator_user_id: ALICE, acceptor_user_id: BOB, initiator_email: alice.email, acceptor_email: bob.email }),
    })
    expect(reg.status).toBe(200)

    // ── Bob receives the mail: staged offer, then accept (consent + accept) via RPC. ──
    const staged = await ingest(mailed[0].body, bobDb, bob, 'email:test')
    expect(staged?.handshake_result?.staged, JSON.stringify(staged)).toBe(true)
    setSSOSessionProvider(() => bob)
    const listed = (await handleHandshakeRPC('handshake.list', {}, bobDb)) as any
    const offerRow = (listed.records as any[]).find((r) => r.handshake_id === hsId)
    const acc = (await handleHandshakeRPC(
      'handshake.accept',
      {
        handshake_id: hsId,
        sharing_mode: 'reciprocal',
        fromAccountId: 'acct-b',
        senderX25519PublicKeyB64: MOCK_EXTENSION_X25519_PUBLIC_B64,
        expected_preview_hash: offerRow.connect_offer_preview.preview_hash,
      },
      bobDb,
    )) as any
    expect(acc.success, JSON.stringify(acc)).toBe(true)
    const acceptWire = JSON.parse(mailed[1].body)
    expect(acceptWire.capsule_type).toBe('accept')
    expect(acceptWire.core.initiate_core_hash).toBe(alicePins0.initiate_core_hash)

    const bobRec = getHandshakeRecord(bobDb, hsId)!
    const bobPins = getHandshakePins(bobDb, hsId)!
    expect(bobRec.state).toBe(HandshakeState.ACCEPTED)
    expect(bobRec.local_role).toBe('acceptor')
    expect(bobPins.peer_sig_kid).toBe(initiateWire.core.sig_kid)
    expect(bobPins.local_sig_kid).toBe(acceptWire.core.sig_kid)
    // Self-ingest of the own accept keeps the received chain at Alice's initiate.
    expect(bobRec.last_capsule_hash_received).toBe(alicePins0.initiate_core_hash)

    // ── The relay carries the accept unchanged; Alice ingests it. ──
    expect([200, 202]).toContain(await relayPost(acceptWire, BOB_TOKEN))
    const acceptFromRelay = lastStored(hsId)!
    expect(JSON.parse(acceptFromRelay)).toEqual(acceptWire)
    const aliceAccept = await ingest(acceptFromRelay, aliceDb, alice)
    expect(aliceAccept.success, JSON.stringify(aliceAccept.handshake_result ?? aliceAccept)).toBe(true)
    expect(aliceAccept.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACCEPTED)
    const alicePins = getHandshakePins(aliceDb, hsId)!
    expect(alicePins.peer_sig_kid).toBe(acceptWire.core.sig_kid)
    expect(alicePins.peer_kem_kid).toBe(bobPins.local_kem_kid)

    // ── Bilateral context_sync over the relay. Each side's own context_sync is sent first
    //    (the ACCEPTED → ACTIVE gate needs last_seq_sent >= 1 on the receiver). ──
    const bobCs = contextSync(bobDb, bob, alice, hsId)
    commitSentV4(bobDb, bobCs)
    const aliceCs = contextSync(aliceDb, alice, bob, hsId)
    commitSentV4(aliceDb, aliceCs)
    expect(aliceCs.seq).toBe(1)
    expect(aliceCs.wire.core.prev_core_hash).toBe(alicePins0.initiate_core_hash)
    expect(bobCs.seq).toBe(1)
    expect(bobCs.wire.core.prev_core_hash).toBe(coreHashV4(acceptWire.core))

    expect([200, 202]).toContain(await relayPost(aliceCs.wire, ALICE_TOKEN))
    const bobIn = await ingest(lastStored(hsId)!, bobDb, bob)
    expect(bobIn.success, JSON.stringify(bobIn.handshake_result ?? bobIn)).toBe(true)
    expect(bobIn.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACTIVE)

    expect([200, 202]).toContain(await relayPost(bobCs.wire, BOB_TOKEN))
    const aliceIn = await ingest(lastStored(hsId)!, aliceDb, alice)
    expect(aliceIn.success, JSON.stringify(aliceIn.handshake_result ?? aliceIn)).toBe(true)
    expect(aliceIn.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACTIVE)

    // ── Negative: replay, forged signer with Alice's kid, skipped chain link. ──
    const replay = await ingest(JSON.stringify(aliceCs.wire), bobDb, bob)
    expect(replay.success).toBe(false)

    const mallory = makeDb()
    createHandshakeHybridKeys(mallory, hsId)
    const forgedFlat = { ...(aliceCs.wire.core as Record<string, unknown>), seq: 2, nonce: 'f'.repeat(64) }
    const forged = buildWireV4(mallory, { ...forgedFlat, capsule_type: 'context_sync' }, { prevCoreHash: aliceCs.coreHash })
    const forgedWire = JSON.parse(JSON.stringify(forged.wire))
    forgedWire.core.sig_kid = alicePins0.local_sig_kid
    const forgedIn = await ingest(JSON.stringify(forgedWire), bobDb, bob)
    expect(forgedIn.success).toBe(false)
    expect(forgedIn.handshake_result?.reason ?? forgedIn.reason).toBe('SIGNATURE_INVALID')

    const refresh = () => {
      const rec = getHandshakeRecord(aliceDb, hsId)!
      return emitHandshakeV4(
        aliceDb,
        buildRefreshCapsule(alice, {
          handshake_id: hsId,
          counterpartyUserId: bob.wrdesk_user_id,
          counterpartyEmail: bob.email,
          last_seq_sent: rec.last_seq_sent ?? 0,
          last_seq_received: rec.last_seq_received ?? 0,
          last_capsule_hash_received: rec.last_capsule_hash_received,
          context_block_proofs: [],
          local_public_key: rec.local_public_key!,
          local_private_key: rec.local_private_key!,
        }),
      )
    }
    const skipped = refresh()
    commitSentV4(aliceDb, skipped) // sent but never delivered
    const next = refresh()
    expect(next.seq).toBe(skipped.seq + 1)
    const gapIn = await ingest(JSON.stringify(next.wire), bobDb, bob)
    expect(gapIn.success).toBe(false)
    expect(gapIn.handshake_result?.reason).toBe('INVALID_CHAIN')
  })
})

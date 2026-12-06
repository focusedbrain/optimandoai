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
 * Step 7c: KEM and signing-key rotation by refresh, and the signed revoke on local revocation.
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
import { buildContextSyncCapsuleWithContent, buildRefreshCapsule } from '../capsuleBuilder'
import { computeBlockHash, type ContextBlockForCommitment } from '../contextCommitment'
import { canonicalRebuild } from '../canonicalRebuild'
import { unsealContextSyncCapsuleIfNeeded } from '../contextSyncSeal'
import { buildTestSession } from '../sessionFactory'
import { getHandshakePins } from '../peerKeyPins'
import { commitSentV4, emitHandshakeV4 } from '../outboundV4'
import { createHandshakeHybridKeys, getHandshakeHybridPublicKeys, openItemForHandshake } from '../hybridKeyStore'
import { decodeKemPublicKeys, sealItem } from '@repo/wr-crypto'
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

  /** Context sync from `who` on its own chain, as tryEnqueueContextSync builds it (content sealed). */
  function contextSync(db: any, who: SSOSession, peer: SSOSession, hsId: string, blocks: ContextBlockForCommitment[] = []) {
    const rec = getHandshakeRecord(db, hsId)!
    const { capsule, sealBlocks } = buildContextSyncCapsuleWithContent(who, {
      handshake_id: hsId,
      counterpartyUserId: peer.wrdesk_user_id,
      counterpartyEmail: peer.email,
      last_seq_sent: rec.last_seq_sent ?? 0,
      last_seq_received: rec.last_seq_received ?? 0,
      last_capsule_hash_received: rec.last_capsule_hash_received,
      context_blocks: blocks,
      local_public_key: rec.local_public_key!,
      local_private_key: rec.local_private_key!,
    })
    return emitHandshakeV4(db, capsule, { sealBlocks })
  }

  /** initiate → accept → bilateral context_sync over the relay, asserting each step; both ACTIVE. */
  async function formActive(opts: { aliceBlocks?: ContextBlockForCommitment[] } = {}) {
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
    const aliceCs = contextSync(aliceDb, alice, bob, hsId, opts.aliceBlocks)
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

    return { alice, bob, aliceDb, bobDb, hsId, alicePins0, acceptWire, aliceCs, bobCs }
  }

  /** A refresh from Alice on her chain (as the handshake.refresh RPC builds it). */
  function aliceRefresh(aliceDb: any, alice: SSOSession, bob: SSOSession, hsId: string, opts: Parameters<typeof emitHandshakeV4>[2] = {}) {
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
      opts,
    )
  }

  it('initiate → accept → bilateral context_sync reaches ACTIVE with pinned hybrid keys', async () => {
    const { alice, bob, aliceDb, bobDb, hsId, alicePins0, aliceCs } = await formActive()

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

    const refresh = () => aliceRefresh(aliceDb, alice, bob, hsId)
    const skipped = refresh()
    commitSentV4(aliceDb, skipped) // sent but never delivered
    const next = refresh()
    expect(next.seq).toBe(skipped.seq + 1)
    const gapIn = await ingest(JSON.stringify(next.wire), bobDb, bob)
    expect(gapIn.success).toBe(false)
    expect(gapIn.handshake_result?.reason).toBe('INVALID_CHAIN')
  })
  it('refresh rotates the KEM set: the peer re-pins it and the old KEM key no longer opens', async () => {
    const { alice, bob, aliceDb, bobDb, hsId } = await formActive()
    const oldKem = getHandshakeHybridPublicKeys(aliceDb, hsId)!
    const sealedToOld = await sealItem(decodeKemPublicKeys(oldKem.kem_keys), 'wr.test.rotation', 'item', { t: 1 }, new Uint8Array([1, 2, 3]))

    // Refresh RPC with KEM rotation; mailed (captured), then carried by the relay to Bob.
    setSSOSessionProvider(() => alice)
    mailed.length = 0
    const r = (await handleHandshakeRPC('handshake.refresh', { handshake_id: hsId, fromAccountId: 'acct-a', rotate_keys: 'kem' }, aliceDb)) as any
    expect(r.success, JSON.stringify(r)).toBe(true)
    expect(r.rotated).toEqual({ sig: false, kem: true })
    const rotWire = JSON.parse(mailed[0].body)
    expect(rotWire.core.kem_keys).toBeDefined()
    expect(rotWire.core.next_sig_keys).toBeUndefined()
    const newKem = getHandshakeHybridPublicKeys(aliceDb, hsId)!
    expect(newKem.kem_kid).not.toBe(oldKem.kem_kid)
    expect(newKem.sig_kid).toBe(oldKem.sig_kid)
    expect(getHandshakePins(aliceDb, hsId)!.local_kem_kid).toBe(newKem.kem_kid)

    expect([200, 202]).toContain(await relayPost(rotWire, ALICE_TOKEN))
    const bobIn = await ingest(lastStored(hsId)!, bobDb, bob)
    expect(bobIn.success, JSON.stringify(bobIn.handshake_result ?? bobIn)).toBe(true)
    const bobPins = getHandshakePins(bobDb, hsId)!
    expect(bobPins.peer_kem_kid).toBe(newKem.kem_kid)
    expect(bobPins.peer_kem_keys).toEqual(newKem.kem_keys)

    // Old-key packages are gone with the old seeds; new-key packages open.
    await expect(openItemForHandshake(aliceDb, hsId, sealedToOld, 'wr.test.rotation', 'item')).rejects.toThrow()
    const sealedToNew = await sealItem(decodeKemPublicKeys(bobPins.peer_kem_keys!), 'wr.test.rotation', 'item', { t: 2 }, new Uint8Array([4]))
    const opened = await openItemForHandshake(aliceDb, hsId, sealedToNew, 'wr.test.rotation', 'item')
    expect(Array.from(opened.plaintext)).toEqual([4])
  })

  it('refresh rotates the signing set only when both signatures verify', async () => {
    const { alice, bob, aliceDb, bobDb, hsId, alicePins0 } = await formActive()
    const oldKid = alicePins0.local_sig_kid!

    // A rotation whose second signature (by the next key) is broken is refused; pins unchanged.
    const bad = aliceRefresh(aliceDb, alice, bob, hsId, { rotate: { sig: true } })
    const badWire = JSON.parse(JSON.stringify(bad.wire))
    expect(badWire.sig_next).toBeDefined()
    badWire.sig_next = JSON.parse(JSON.stringify(bad.wire.sig))
    const badIn = await ingest(JSON.stringify(badWire), bobDb, bob)
    expect(badIn.success).toBe(false)
    expect(badIn.handshake_result?.reason).toBe('SIGNATURE_INVALID')
    expect(getHandshakePins(bobDb, hsId)!.peer_sig_kid).toBe(oldKid)

    // The real rotation (same prepared next set) verifies under both keys and re-pins.
    const rot = aliceRefresh(aliceDb, alice, bob, hsId, { rotate: { sig: true } })
    expect(rot.rotation?.next_sig?.sig_kid).toBe(bad.rotation?.next_sig?.sig_kid)
    expect(rot.wire.core.sig_kid).toBe(oldKid)
    commitSentV4(aliceDb, rot)
    const newKid = rot.rotation!.next_sig!.sig_kid
    expect(getHandshakeHybridPublicKeys(aliceDb, hsId)!.sig_kid).toBe(newKid)
    const rotIn = await ingest(JSON.stringify(rot.wire), bobDb, bob)
    expect(rotIn.success, JSON.stringify(rotIn.handshake_result ?? rotIn)).toBe(true)
    expect(getHandshakePins(bobDb, hsId)!.peer_sig_kid).toBe(newKid)

    // Later capsules are signed by the new key and verify; the old kid is no longer accepted.
    const after = aliceRefresh(aliceDb, alice, bob, hsId)
    commitSentV4(aliceDb, after)
    expect(after.wire.core.sig_kid).toBe(newKid)
    const staleKid = JSON.parse(JSON.stringify(after.wire))
    staleKid.core.sig_kid = oldKid
    const staleIn = await ingest(JSON.stringify(staleKid), bobDb, bob)
    expect(staleIn.success).toBe(false)
    expect(staleIn.handshake_result?.reason).toBe('SIGNATURE_INVALID')
    const afterIn = await ingest(JSON.stringify(after.wire), bobDb, bob)
    expect(afterIn.success, JSON.stringify(afterIn.handshake_result ?? afterIn)).toBe(true)
  })

  it('local revocation sends a signed revoke; the peer verifies it and revokes too', async () => {
    const { alice, bob, aliceDb, bobDb, hsId } = await formActive()
    // The queue needs a target; delivery itself goes through the relay below.
    aliceDb.prepare('UPDATE handshakes SET p2p_endpoint = ? WHERE handshake_id = ?').run('http://127.0.0.1:9/beap/ingest', hsId)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('down', { status: 503 }))
    try {
      setSSOSessionProvider(() => alice)
      const rev = (await handleHandshakeRPC('handshake.initiateRevocation', { handshakeId: hsId }, aliceDb)) as any
      expect(rev.success).toBe(true)
      expect(rev.peer_notified, JSON.stringify(rev)).toBe(true)
    } finally {
      fetchSpy.mockRestore()
    }
    expect(getHandshakeRecord(aliceDb, hsId)!.state).toBe(HandshakeState.REVOKED)
    const row = aliceDb
      .prepare('SELECT capsule_json FROM outbound_capsule_queue WHERE handshake_id = ? ORDER BY id DESC LIMIT 1')
      .get(hsId) as { capsule_json: string }
    const revokeWire = JSON.parse(row.capsule_json)
    expect(revokeWire.capsule_type).toBe('revoke')
    expect(Object.keys(revokeWire).sort()).toEqual(['capsule_type', 'core', 'sig'])

    // A revoke signed by anyone else is refused; the real one revokes Bob's side.
    const mallory = makeDb()
    createHandshakeHybridKeys(mallory, hsId)
    const forged = buildWireV4(mallory, { ...(revokeWire.core as Record<string, unknown>), capsule_type: 'revoke' }, { prevCoreHash: revokeWire.core.prev_core_hash })
    const forgedWire = JSON.parse(JSON.stringify(forged.wire))
    forgedWire.core.sig_kid = revokeWire.core.sig_kid
    const forgedIn = await ingest(JSON.stringify(forgedWire), bobDb, bob)
    expect(forgedIn.success).toBe(false)
    expect(getHandshakeRecord(bobDb, hsId)!.state).toBe(HandshakeState.ACTIVE)

    expect([200, 202]).toContain(await relayPost(revokeWire, ALICE_TOKEN))
    const bobIn = await ingest(lastStored(hsId)!, bobDb, bob)
    expect(bobIn.success, JSON.stringify(bobIn.handshake_result ?? bobIn)).toBe(true)
    expect(getHandshakeRecord(bobDb, hsId)!.state).toBe(HandshakeState.REVOKED)
  })
  it('context_sync content is sealed to the pinned KEM set, verified before it is opened, and bound to the proofs', async () => {
    const content = JSON.stringify({ note: 'shared with bob only', n: 7 })
    const blocks: ContextBlockForCommitment[] = [{ block_id: 'ctx-rig-001', block_hash: computeBlockHash(content), type: 'text', content }]
    const { alice, bob, aliceDb, bobDb, hsId, aliceCs } = await formActive({ aliceBlocks: blocks })

    // On the wire: proof-only blocks, the content only as WR-KEM/1 ciphertext inside the signed core.
    const core = aliceCs.wire.core as Record<string, any>
    expect(JSON.stringify(aliceCs.wire)).not.toContain('shared with bob only')
    expect(Object.keys(core.context_blocks_sealed).sort()).toEqual(['ct', 'kem', 'nonce'])
    expect(core.context_blocks_sealed.kem.rkid).toBe(getHandshakePins(aliceDb, hsId)!.peer_kem_kid)
    expect(core.context_blocks.every((b: any) => b.content === undefined || b.content === null)).toBe(true)

    // Bob stored the opened content (received side).
    const stored = bobDb
      .prepare("SELECT payload FROM context_blocks WHERE handshake_id = ? AND source = 'received'")
      .all(hsId) as Array<{ payload: string }>
    expect(stored.map((r) => r.payload).join(' ')).toContain('shared with bob only')

    const unseal = (wire: unknown) => {
      const rebuilt = canonicalRebuild({ wire_v4: wire })
      expect(rebuilt.ok, JSON.stringify(rebuilt)).toBe(true)
      return unsealContextSyncCapsuleIfNeeded(bobDb, getHandshakeRecord, (rebuilt as any).capsule)
    }

    // A changed ciphertext breaks the signature: nothing is opened.
    const tampered = JSON.parse(JSON.stringify(aliceCs.wire))
    const ct: string = tampered.core.context_blocks_sealed.ct
    tampered.core.context_blocks_sealed.ct = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1)
    const t = await unseal(tampered)
    expect(t.ok).toBe(false)
    expect((t as any).message).toMatch(/signature not verified/)

    // Signed by Alice, but the sealed content does not match the signed proof: refused after opening.
    const rec = getHandshakeRecord(aliceDb, hsId)!
    const { capsule, sealBlocks } = buildContextSyncCapsuleWithContent(alice, {
      handshake_id: hsId,
      counterpartyUserId: bob.wrdesk_user_id,
      counterpartyEmail: bob.email,
      last_seq_sent: rec.last_seq_sent ?? 0,
      last_seq_received: rec.last_seq_received ?? 0,
      last_capsule_hash_received: rec.last_capsule_hash_received,
      context_blocks: blocks,
      local_public_key: rec.local_public_key!,
      local_private_key: rec.local_private_key!,
    })
    const swapped = emitHandshakeV4(aliceDb, capsule, { sealBlocks: [{ ...sealBlocks[0], content: 'something else' }] })
    const m = await unseal(swapped.wire)
    expect(m.ok).toBe(false)
    expect((m as any).message).toMatch(/does not match its proof/)
  })
})

/**
 * TEST-ONLY rig helpers for handshake v4 over the real coordination relay (two instances,
 * separate SQLite databases and identities). The capsules are the signed v4 wires the
 * production paths emit:
 *
 *   initiate  handshake.initiate RPC (mailed; captured here)
 *   accept    ingest → staged offer → handshake.accept RPC (consent, pins the initiator)
 *   context   buildContextSyncCapsuleWithContent → emitHandshakeV4 → commitSentV4
 *
 * Mirrors the sequence proven in v4.twoParty.rig.test.ts. Not reachable from the production bundle.
 */
import { expect, vi } from 'vitest'
import Database from 'better-sqlite3'

import type { RelayHarness } from './rig/coordinationRelayHarness'
import { migrateHandshakeTables, getHandshakeRecord } from '../db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { handleIngestionRPC } from '../../ingestion/ipc'
import { setEmailSendFn } from '../emailTransport'
import { handleHandshakeRPC, setSSOSessionProvider } from '../ipc'
import { buildContextSyncCapsuleWithContent } from '../capsuleBuilder'
import type { ContextBlockForCommitment } from '../contextCommitment'
import { getHandshakePins } from '../peerKeyPins'
import { commitSentV4, emitHandshakeV4, type EmittedV4 } from '../outboundV4'
import { createHandshakeHybridKeys } from '../hybridKeyStore'
import { buildWireV4 } from '../coreV4'
import { MOCK_EXTENSION_X25519_PUBLIC_B64 } from './mockKeypair'
import { HandshakeState } from '../types'
import type { SSOSession } from '../types'
import type { HandshakeWireV4 } from '@repo/ingestion-core'

export function makeRigDb(): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

export function rigIngest(json: string, db: any, as: SSOSession, channel = 'relay:test') {
  return handleIngestionRPC(
    'ingestion.ingest',
    { rawInput: { body: json, mime_type: 'application/vnd.beap+json' }, sourceType: 'email', transportMeta: { channel_id: channel } },
    db,
    as,
  )
}

export async function rigRelayPost(relay: RelayHarness, capsule: unknown, token: string): Promise<number> {
  const res = await relay.request('POST', '/beap/capsule', { auth: token, contentType: 'application/json', body: JSON.stringify(capsule) })
  if (res.status >= 400) console.log('[V4-RIG] relayPost', res.status, res.body.slice(0, 300))
  return res.status
}

export function rigLastStored(relay: RelayHarness, handshakeId: string): string | undefined {
  const row = relay
    .db()
    .prepare('SELECT capsule_json FROM coordination_capsules WHERE handshake_id = ? ORDER BY received_at DESC, rowid DESC LIMIT 1')
    .get(handshakeId) as { capsule_json: string } | undefined
  return row?.capsule_json
}

/** Captures mailed capsule bodies (the email transport of the initiate/accept RPCs). */
export function captureMail(): Array<{ to: string; body: string }> {
  const mailed: Array<{ to: string; body: string }> = []
  setEmailSendFn(
    vi.fn().mockImplementation(async (_acct: string, payload: any) => {
      mailed.push({ to: payload.to[0], body: payload.bodyText })
      return { success: true, messageId: `m${mailed.length}` }
    }),
  )
  return mailed
}

/** Context sync from `who` on its own chain, as tryEnqueueContextSync builds it (content sealed). */
export function contextSyncV4(db: any, who: SSOSession, peer: SSOSession, hsId: string, blocks: ContextBlockForCommitment[] = []): EmittedV4 {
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

/**
 * A signed v4 wire for a capsule that only has to cross the relay (no receiving instance):
 * signed by a throwaway sender key store, continuing a chain at `prevCoreHash`.
 */
export function signedRelayWireV4(flat: Record<string, unknown>, prevCoreHash: string): HandshakeWireV4 {
  const signerDb = makeRigDb()
  createHandshakeHybridKeys(signerDb, String(flat.handshake_id))
  return buildWireV4(signerDb, flat, { prevCoreHash }).wire
}

export interface RigPairArgs {
  relay: RelayHarness
  alice: SSOSession
  bob: SSOSession
  aliceToken: string
  bobToken: string
  aliceDb: any
  bobDb: any
}

/**
 * Alice initiates (RPC, mailed), the handshake is registered on the relay, Bob ingests the
 * mailed initiate and accepts it (RPC). Returns both wires; the accept is not delivered yet.
 */
export async function initiateAndAcceptV4(args: Omit<RigPairArgs, 'bobToken'>) {
  const { relay, alice, bob, aliceToken, aliceDb, bobDb } = args
  const mailed = captureMail()

  setSSOSessionProvider(() => alice)
  const init = (await handleHandshakeRPC(
    'handshake.initiate',
    { receiverUserId: bob.wrdesk_user_id, receiverEmail: bob.email, fromAccountId: 'acct-a' },
    aliceDb,
  )) as any
  expect(init.success, JSON.stringify(init)).toBe(true)
  const hsId: string = init.handshake_id
  expect(mailed).toHaveLength(1)
  const initiateWire = JSON.parse(mailed[0].body)
  expect(Object.keys(initiateWire).sort()).toEqual(['capsule_type', 'core', 'sig'])

  const reg = await relay.request('POST', '/beap/register-handshake', {
    auth: aliceToken,
    contentType: 'application/json',
    body: JSON.stringify({
      handshake_id: hsId,
      initiator_user_id: alice.wrdesk_user_id,
      acceptor_user_id: bob.wrdesk_user_id,
      initiator_email: alice.email,
      acceptor_email: bob.email,
    }),
  })
  expect(reg.status).toBe(200)

  const staged = await rigIngest(mailed[0].body, bobDb, bob, 'email:test')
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
  expect(mailed).toHaveLength(2)
  const acceptWire = JSON.parse(mailed[1].body)
  expect(acceptWire.capsule_type).toBe('accept')
  expect(getHandshakeRecord(bobDb, hsId)!.state).toBe(HandshakeState.ACCEPTED)
  return { hsId, initiateWire, acceptWire }
}

/**
 * initiate → accept → bilateral context_sync, with the accept and both context_syncs carried
 * by the real relay (byte-for-byte). Both instances end ACTIVE with each other's keys pinned.
 */
export async function formActiveV4(args: RigPairArgs) {
  const { relay, alice, bob, aliceToken, bobToken, aliceDb, bobDb } = args
  const { hsId, initiateWire, acceptWire } = await initiateAndAcceptV4(args)

  // The relay carries the accept unchanged; Alice ingests it.
  expect([200, 202]).toContain(await rigRelayPost(relay, acceptWire, bobToken))
  const acceptFromRelay = rigLastStored(relay, hsId)!
  expect(JSON.parse(acceptFromRelay)).toEqual(acceptWire)
  const aliceAccept = await rigIngest(acceptFromRelay, aliceDb, alice)
  expect(aliceAccept.success, JSON.stringify(aliceAccept.handshake_result ?? aliceAccept)).toBe(true)
  expect(aliceAccept.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACCEPTED)

  // Each side's own context_sync is sent first (the ACCEPTED → ACTIVE gate needs
  // last_seq_sent >= 1 on the receiver), then carried by the relay to the peer.
  const bobCs = contextSyncV4(bobDb, bob, alice, hsId)
  commitSentV4(bobDb, bobCs)
  const aliceCs = contextSyncV4(aliceDb, alice, bob, hsId)
  commitSentV4(aliceDb, aliceCs)

  expect([200, 202]).toContain(await rigRelayPost(relay, aliceCs.wire, aliceToken))
  const bobIn = await rigIngest(rigLastStored(relay, hsId)!, bobDb, bob)
  expect(bobIn.success, JSON.stringify(bobIn.handshake_result ?? bobIn)).toBe(true)
  expect(bobIn.handshake_result?.handshakeRecord?.last_seq_received).toBe(1)
  expect(bobIn.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACTIVE)

  expect([200, 202]).toContain(await rigRelayPost(relay, bobCs.wire, bobToken))
  const aliceIn = await rigIngest(rigLastStored(relay, hsId)!, aliceDb, alice)
  expect(aliceIn.success, JSON.stringify(aliceIn.handshake_result ?? aliceIn)).toBe(true)
  expect(aliceIn.handshake_result?.handshakeRecord?.last_seq_received).toBe(1)
  expect(aliceIn.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACTIVE)

  return {
    hsId,
    initiateWire,
    acceptWire,
    aliceCs,
    bobCs,
    alicePins: getHandshakePins(aliceDb, hsId)!,
    bobPins: getHandshakePins(bobDb, hsId)!,
  }
}

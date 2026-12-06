/**
 * Handshake v4: receive-side state and context rules, between two real instances (separate
 * SQLite databases and identities). These rules were covered by the legacy-format suites
 * (hardening-verification C5/C7/E/D9, e2e.pipeline P11), removed in step 7e with the format.
 *
 *   - a refresh before the bilateral context_sync → CONTEXT_SYNC_REQUIRED
 *   - a second context_sync on an ACTIVE handshake → INVALID_STATE_TRANSITION
 *   - a refresh carrying context_blocks without a stored commitment → CONTEXT_COMMITMENT_MISMATCH
 *   - a rejected capsule leaves the record unchanged
 *   - an initiate whose sender is the local user is refused (ownership)
 *
 * Run under Electron's Node ABI (node scripts/vitest-electron.cjs run <thisFile>).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3'

import { migrateHandshakeTables, getHandshakeRecord } from '../db'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { handleIngestionRPC } from '../../ingestion/ipc'
import { installInMemoryConnectOffers, uninstallInMemoryConnectOffers } from './connectOfferConsentTestKit'
import { setEmailSendFn, _resetEmailSendFn } from '../emailTransport'
import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import { buildContextSyncCapsuleWithContent, buildRefreshCapsule } from '../capsuleBuilder'
import { commitSentV4, emitHandshakeV4 } from '../outboundV4'
import { buildTestSession } from '../sessionFactory'
import { MOCK_EXTENSION_X25519_PUBLIC_B64 } from './mockKeypair'
import { HandshakeState } from '../types'
import type { SSOSession } from '../types'

const session = (u: string): SSOSession => buildTestSession({ wrdesk_user_id: u, sub: u, email: `${u}@dev.test` })

function makeDb(): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  migrateIngestionTables(db)
  return db
}

function ingest(json: string, db: any, as: SSOSession) {
  return handleIngestionRPC(
    'ingestion.ingest',
    { rawInput: { body: json, mime_type: 'application/vnd.beap+json' }, sourceType: 'email', transportMeta: { channel_id: 'email:test' } },
    db,
    as,
  )
}

describe('handshake v4 receive rules (two instances)', () => {
  const mailed: string[] = []

  beforeEach(() => {
    installInMemoryConnectOffers()
    mailed.length = 0
    _resetEmailSendFn()
    setEmailSendFn(
      vi.fn().mockImplementation(async (_acct: string, payload: any) => {
        mailed.push(payload.bodyText)
        return { success: true, messageId: `m${mailed.length}` }
      }),
    )
  })
  afterEach(() => {
    uninstallInMemoryConnectOffers()
    _resetSSOSessionProvider()
  })

  /** initiate → accept, both sides ACCEPTED (no context_sync yet). */
  async function formAccepted() {
    const alice = session('aliceuser')
    const bob = session('bobuser')
    const aliceDb = makeDb()
    const bobDb = makeDb()

    setSSOSessionProvider(() => alice)
    const init = (await handleHandshakeRPC(
      'handshake.initiate',
      { receiverUserId: bob.wrdesk_user_id, receiverEmail: bob.email, fromAccountId: 'acct-a' },
      aliceDb,
    )) as any
    expect(init.success, JSON.stringify(init)).toBe(true)
    const hsId: string = init.handshake_id
    const initiateJson = mailed[0]

    const staged = await ingest(initiateJson, bobDb, bob)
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
    const aliceAccept = await ingest(mailed[1], aliceDb, alice)
    expect(aliceAccept.success, JSON.stringify(aliceAccept.handshake_result ?? aliceAccept)).toBe(true)
    expect(getHandshakeRecord(aliceDb, hsId)!.state).toBe(HandshakeState.ACCEPTED)
    return { alice, bob, aliceDb, bobDb, hsId, initiateJson }
  }

  function contextSync(db: any, who: SSOSession, peer: SSOSession, hsId: string) {
    const rec = getHandshakeRecord(db, hsId)!
    const { capsule, sealBlocks } = buildContextSyncCapsuleWithContent(who, {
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
    const e = emitHandshakeV4(db, capsule, { sealBlocks })
    commitSentV4(db, e)
    return e
  }

  function refresh(db: any, who: SSOSession, peer: SSOSession, hsId: string, contextBlocks?: any[]) {
    const rec = getHandshakeRecord(db, hsId)!
    const e = emitHandshakeV4(
      db,
      buildRefreshCapsule(who, {
        handshake_id: hsId,
        counterpartyUserId: peer.wrdesk_user_id,
        counterpartyEmail: peer.email,
        last_seq_sent: rec.last_seq_sent ?? 0,
        last_seq_received: rec.last_seq_received ?? 0,
        last_capsule_hash_received: rec.last_capsule_hash_received,
        ...(contextBlocks ? { context_blocks: contextBlocks } : { context_block_proofs: [] }),
        local_public_key: rec.local_public_key!,
        local_private_key: rec.local_private_key!,
      }),
    )
    commitSentV4(db, e)
    return e
  }

  async function formActive() {
    const f = await formAccepted()
    const bobCs = contextSync(f.bobDb, f.bob, f.alice, f.hsId)
    const aliceCs = contextSync(f.aliceDb, f.alice, f.bob, f.hsId)
    const bobIn = await ingest(JSON.stringify(aliceCs.wire), f.bobDb, f.bob)
    expect(bobIn.success, JSON.stringify(bobIn.handshake_result ?? bobIn)).toBe(true)
    const aliceIn = await ingest(JSON.stringify(bobCs.wire), f.aliceDb, f.alice)
    expect(aliceIn.success, JSON.stringify(aliceIn.handshake_result ?? aliceIn)).toBe(true)
    expect(getHandshakeRecord(f.aliceDb, f.hsId)!.state).toBe(HandshakeState.ACTIVE)
    expect(getHandshakeRecord(f.bobDb, f.hsId)!.state).toBe(HandshakeState.ACTIVE)
    return f
  }

  it('refresh before the context_sync → CONTEXT_SYNC_REQUIRED, record unchanged', async () => {
    const { alice, bob, aliceDb, bobDb, hsId } = await formAccepted()
    const before = getHandshakeRecord(aliceDb, hsId)!
    const early = refresh(bobDb, bob, alice, hsId)
    const r = await ingest(JSON.stringify(early.wire), aliceDb, alice)
    expect(r.success).toBe(false)
    expect(r.handshake_result?.reason).toBe('CONTEXT_SYNC_REQUIRED')
    const after = getHandshakeRecord(aliceDb, hsId)!
    expect(after.state).toBe(before.state)
    expect(after.last_seq_received).toBe(before.last_seq_received)
    expect(after.last_capsule_hash_received).toBe(before.last_capsule_hash_received)
  })

  it('second context_sync on an ACTIVE handshake → INVALID_STATE_TRANSITION', async () => {
    const { alice, bob, aliceDb, bobDb, hsId } = await formActive()
    const again = contextSync(aliceDb, alice, bob, hsId)
    expect(again.seq).toBe(2)
    const r = await ingest(JSON.stringify(again.wire), bobDb, bob)
    expect(r.success).toBe(false)
    expect(r.handshake_result?.reason).toBe('INVALID_STATE_TRANSITION')
  })

  it('refresh with context_blocks but no stored commitment → CONTEXT_COMMITMENT_MISMATCH, record unchanged', async () => {
    const { alice, bob, aliceDb, bobDb, hsId } = await formActive()
    expect(getHandshakeRecord(bobDb, hsId)!.initiator_context_commitment).toBeNull()
    const before = getHandshakeRecord(bobDb, hsId)!
    const withBlocks = refresh(aliceDb, alice, bob, hsId, [
      { block_id: 'ctx-r-001', block_hash: 'a'.repeat(64), type: 'text', content: null },
    ])
    expect(Array.isArray((withBlocks.wire.core as any).context_blocks)).toBe(true)
    const r = await ingest(JSON.stringify(withBlocks.wire), bobDb, bob)
    expect(r.success).toBe(false)
    expect(r.handshake_result?.reason).toBe('CONTEXT_COMMITMENT_MISMATCH')
    const after = getHandshakeRecord(bobDb, hsId)!
    expect(after.last_seq_received).toBe(before.last_seq_received)
    expect(after.last_capsule_hash_received).toBe(before.last_capsule_hash_received)

    // A plain refresh on the same chain position still goes through afterwards.
    const plain = refresh(aliceDb, alice, bob, hsId)
    expect(plain.wire.core.prev_core_hash).toBe(withBlocks.coreHash)
  })

  it('an initiate whose sender is the local user is refused', async () => {
    const alice = session('aliceuser')
    const bob = session('bobuser')
    setSSOSessionProvider(() => alice)
    const aliceDb = makeDb()
    const init = (await handleHandshakeRPC(
      'handshake.initiate',
      { receiverUserId: bob.wrdesk_user_id, receiverEmail: bob.email, fromAccountId: 'acct-a' },
      aliceDb,
    )) as any
    expect(init.success, JSON.stringify(init)).toBe(true)
    const selfDb = makeDb()
    const r = await ingest(mailed[0], selfDb, alice)
    expect(r.handshake_result?.staged ?? false).toBe(false)
    expect(getHandshakeRecord(selfDb, init.handshake_id)).toBeNull()
  })
})

/**
 * BEAP™ E2E Round-Trip Test
 *
 * Verifies the complete flow:
 *   initiate → accept → refresh (with context blocks) → blocks persisted
 *
 * Uses mocked email transport (captures sent capsules) and processes them
 * through the real pipeline on two separate mock databases (simulating two
 * machines/users). Handshake v4: every capsule is the signed wire the RPCs and
 * emitHandshakeV4 produce; each side's chain is committed when it is sent.
 *
 * T18: Full initiate → accept → refresh round-trip (mocked email gateway)
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { buildTestSession } from '../sessionFactory'
import { createHandshakeTestDb } from './handshakeTestDb'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import {
  installInMemoryConnectOffers,
  uninstallInMemoryConnectOffers,
  submitCapsuleThroughConsentGate,
} from './connectOfferConsentTestKit'
import {
  handleHandshakeRPC,
  setSSOSessionProvider,
  _resetSSOSessionProvider,
} from '../ipc'
import {
  setEmailSendFn,
  _resetEmailSendFn,
} from '../emailTransport'
import {
  buildContextSyncCapsuleWithContent,
  buildRefreshCapsule,
} from '../capsuleBuilder'
import { MOCK_EXTENSION_X25519_PUBLIC_B64, mockKeypairFields } from './mockKeypair'
import { HandshakeState } from '../types'
import type { SSOSession } from '../types'
import { getHandshakeRecord } from '../db'
import { commitSentV4, emitHandshakeV4 } from '../outboundV4'

function aliceSession(): SSOSession {
  return buildTestSession({
    wrdesk_user_id: 'alice-001',
    email: 'alice@company.com',
    sub: 'alice-001',
  })
}

function bobSession(): SSOSession {
  return buildTestSession({
    wrdesk_user_id: 'bob-001',
    email: 'bob@partner.com',
    sub: 'bob-001',
  })
}

// Phase 4 [IX.3.1]: inbound initiates stage a Connect offer; the kit consents
// and re-runs the one pipeline behind the consent gate.
beforeEach(() => installInMemoryConnectOffers())
afterEach(() => uninstallInMemoryConnectOffers())

async function submitCapsule(capsuleJson: string, db: any, session: SSOSession) {
  return submitCapsuleThroughConsentGate(capsuleJson, db, session, { channelId: 'email:test' })
}

describe('BEAP E2E Round-Trip — Two-Party Flow', () => {
  let aliceDb: ReturnType<typeof createHandshakeTestDb>
  let bobDb: ReturnType<typeof createHandshakeTestDb>
  const sentEmails: Array<{ to: string; body: string }> = []

  beforeEach(() => {
    aliceDb = createHandshakeTestDb()
    migrateIngestionTables(aliceDb)
    bobDb = createHandshakeTestDb()
    migrateIngestionTables(bobDb)
    sentEmails.length = 0
    _resetSSOSessionProvider()
    _resetEmailSendFn()
    setEmailSendFn(vi.fn().mockImplementation(async (_acctId, payload) => {
      sentEmails.push({ to: payload.to[0], body: payload.bodyText })
      return { success: true, messageId: `msg-${sentEmails.length}` }
    }))
  })

  test('T18: full initiate → accept → refresh round-trip with context block proofs', async () => {
    const alice = aliceSession()
    const bob = bobSession()

    // ═══════════════════════════════════════════════════════════════════
    // STEP 1: Alice initiates (RPC): her row is formed locally, the signed
    // v4 initiate is mailed to Bob.
    // ═══════════════════════════════════════════════════════════════════
    setSSOSessionProvider(() => alice)
    const init = (await handleHandshakeRPC(
      'handshake.initiate',
      { receiverUserId: bob.wrdesk_user_id, receiverEmail: bob.email, fromAccountId: 'acct-alice-1' },
      aliceDb,
    )) as any
    expect(init.success, JSON.stringify(init)).toBe(true)
    const handshakeId: string = init.handshake_id
    expect(sentEmails).toHaveLength(1)
    expect(aliceDb.getHandshake(handshakeId)?.state).toBe(HandshakeState.PENDING_ACCEPT)

    // Bob receives the initiate via email
    const bobInitResult = await submitCapsule(sentEmails[0].body, bobDb, bob)
    expect(bobInitResult.success).toBe(true)
    expect(bobInitResult.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.PENDING_REVIEW)
    expect(bobInitResult.handshake_result?.handshakeRecord?.local_role).toBe('acceptor')

    // ═══════════════════════════════════════════════════════════════════
    // STEP 2: Bob accepts (RPC); Alice receives the signed accept.
    // ═══════════════════════════════════════════════════════════════════
    setSSOSessionProvider(() => bob)
    const acc = (await handleHandshakeRPC(
      'handshake.accept',
      {
        handshake_id: handshakeId,
        sharing_mode: 'reciprocal',
        fromAccountId: 'acct-bob-1',
        senderX25519PublicKeyB64: MOCK_EXTENSION_X25519_PUBLIC_B64,
      },
      bobDb,
    )) as any
    expect(acc.success, JSON.stringify(acc)).toBe(true)
    expect(sentEmails).toHaveLength(2)
    expect(bobDb.getHandshake(handshakeId)?.state).toBe(HandshakeState.ACCEPTED)

    const aliceAcceptResult = await submitCapsule(sentEmails[1].body, aliceDb, alice)
    expect(aliceAcceptResult.success, JSON.stringify(aliceAcceptResult.handshake_result ?? aliceAcceptResult)).toBe(true)
    // Per design: accept → ACCEPTED; ACTIVE only after context_sync roundtrip
    expect(aliceAcceptResult.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACCEPTED)
    expect(aliceAcceptResult.handshake_result?.handshakeRecord?.sharing_mode).toBe('reciprocal')

    // ═══════════════════════════════════════════════════════════════════
    // STEP 3a: Both parties send context_sync (seq 1 on each chain). Each
    // side's own context_sync is sent first: ACCEPTED → ACTIVE needs
    // last_seq_sent >= 1 on the receiving side.
    // ═══════════════════════════════════════════════════════════════════
    const contextSync = (db: any, who: SSOSession, peer: SSOSession) => {
      const rec = getHandshakeRecord(db, handshakeId)!
      const { capsule, sealBlocks } = buildContextSyncCapsuleWithContent(who, {
        handshake_id: handshakeId,
        counterpartyUserId: peer.wrdesk_user_id,
        counterpartyEmail: peer.email,
        last_seq_sent: rec.last_seq_sent ?? 0,
        last_seq_received: rec.last_seq_received ?? 0,
        last_capsule_hash_received: rec.last_capsule_hash_received,
        context_blocks: [],
        local_public_key: rec.local_public_key!,
        local_private_key: rec.local_private_key!,
      })
      return emitHandshakeV4(db, capsule, { sealBlocks })
    }
    const aliceContextSync = contextSync(aliceDb, alice, bob)
    commitSentV4(aliceDb, aliceContextSync)
    const bobContextSync = contextSync(bobDb, bob, alice)
    commitSentV4(bobDb, bobContextSync)
    expect(aliceContextSync.wire.capsule_type).toBe('context_sync')
    expect(aliceContextSync.seq).toBe(1)
    expect(bobContextSync.seq).toBe(1)

    const bobContextSyncResult = await submitCapsule(JSON.stringify(aliceContextSync.wire), bobDb, bob)
    expect(bobContextSyncResult.success, JSON.stringify(bobContextSyncResult.handshake_result ?? bobContextSyncResult)).toBe(true)
    expect(bobContextSyncResult.handshake_result?.handshakeRecord?.last_seq_received).toBe(1)
    // context_sync (seq 1) received → ACCEPTED → ACTIVE
    expect(bobContextSyncResult.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACTIVE)

    const aliceContextSyncResult = await submitCapsule(JSON.stringify(bobContextSync.wire), aliceDb, alice)
    expect(aliceContextSyncResult.success, JSON.stringify(aliceContextSyncResult.handshake_result ?? aliceContextSyncResult)).toBe(true)
    expect(aliceContextSyncResult.handshake_result?.handshakeRecord?.last_seq_received).toBe(1)
    expect(aliceContextSyncResult.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACTIVE)

    // ═══════════════════════════════════════════════════════════════════
    // STEP 3c: Alice sends a refresh with context block proofs. Its
    // prev_core_hash links to Alice's own context_sync (her chain).
    // ═══════════════════════════════════════════════════════════════════
    const aliceRecord = getHandshakeRecord(aliceDb, handshakeId)!
    const refresh = emitHandshakeV4(
      aliceDb,
      buildRefreshCapsule(alice, {
        handshake_id: handshakeId,
        counterpartyUserId: bob.wrdesk_user_id,
        counterpartyEmail: bob.email,
        last_seq_sent: aliceRecord.last_seq_sent ?? 0,
        last_seq_received: aliceRecord.last_seq_received ?? 0,
        last_capsule_hash_received: aliceRecord.last_capsule_hash_received,
        context_block_proofs: [
          { block_id: 'blk_aabb0011223344', block_hash: 'b'.repeat(64) },
          { block_id: 'blk_ccdd5566778899', block_hash: 'c'.repeat(64) },
        ],
        local_public_key: aliceRecord.local_public_key!,
        local_private_key: aliceRecord.local_private_key!,
      }),
    )
    commitSentV4(aliceDb, refresh)

    expect(refresh.wire.capsule_type).toBe('refresh')
    expect(refresh.wire.core.context_block_proofs).toHaveLength(2)
    expect(refresh.seq).toBe(2)
    expect(refresh.wire.core.prev_core_hash).toBe(aliceContextSync.coreHash)

    // Bob receives and processes the refresh
    const bobRefreshResult = await submitCapsule(JSON.stringify(refresh.wire), bobDb, bob)
    expect(bobRefreshResult.success, JSON.stringify(bobRefreshResult.handshake_result ?? bobRefreshResult)).toBe(true)
    expect(bobRefreshResult.handshake_result?.handshakeRecord?.state).toBe(HandshakeState.ACTIVE)
    expect(bobRefreshResult.handshake_result?.blocksStored).toBe(2)
  })

  test('builder tests — refresh with context_block_proofs vs without', () => {
    const session = buildTestSession({ wrdesk_user_id: 'u-a' })

    const withProofs = buildRefreshCapsule(session, {
      handshake_id: 'hs-test',
      counterpartyUserId: 'u-b',
      counterpartyEmail: 'counterparty@test.com',
      last_seq_received: 0,
      last_capsule_hash_received: 'a'.repeat(64),
      context_block_proofs: [
        { block_id: 'blk_aabb11223344', block_hash: 'x'.repeat(64) },
      ],
      ...mockKeypairFields(),
    })
    expect(withProofs.context_block_proofs).toHaveLength(1)
    expect(withProofs.context_block_proofs![0].block_id).toBe('blk_aabb11223344')

    const withoutProofs = buildRefreshCapsule(session, {
      handshake_id: 'hs-test',
      counterpartyUserId: 'u-b',
      counterpartyEmail: 'counterparty@test.com',
      last_seq_received: 0,
      last_capsule_hash_received: 'a'.repeat(64),
      ...mockKeypairFields(),
    })
    expect(withoutProofs.context_block_proofs).toBeUndefined()
  })

  test('T2: computeCapsuleHash NOT affected by context_block_proofs (by design)', () => {
    const session = buildTestSession({ wrdesk_user_id: 'u-a' })
    const ts = '2026-03-01T00:00:00.000Z'

    const withProofs = buildRefreshCapsule(session, {
      handshake_id: 'hs-hash-test',
      counterpartyUserId: 'u-b',
      counterpartyEmail: 'counterparty@test.com',
      last_seq_received: 0,
      last_capsule_hash_received: 'a'.repeat(64),
      timestamp: ts,
      context_block_proofs: [
        { block_id: 'blk_abc123', block_hash: 'x'.repeat(64) },
      ],
      ...mockKeypairFields(),
    })

    const withoutProofs = buildRefreshCapsule(session, {
      handshake_id: 'hs-hash-test',
      counterpartyUserId: 'u-b',
      counterpartyEmail: 'counterparty@test.com',
      last_seq_received: 0,
      last_capsule_hash_received: 'a'.repeat(64),
      timestamp: ts,
      ...mockKeypairFields(),
    })

    // Hashes should be identical because context_block_proofs are intentionally
    // excluded from the capsule hash (block-level hashes track content)
    expect(withProofs.capsule_hash).toBe(withoutProofs.capsule_hash)
  })
})

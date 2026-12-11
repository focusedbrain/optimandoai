/**
 * Item A — the accept handler compares the capsule's pairing code with this
 * device's own code directly. The user types nothing; three outcomes:
 * match → the accept continues; mismatch → refused naming both codes;
 * local code unavailable → refused visibly.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest'

const mockGetInstanceId = vi.hoisted(() => vi.fn(() => 'acceptor-orch-1'))
const mockGetPairingCode = vi.hoisted(() => vi.fn<() => string>(() => '123456'))

vi.mock('../../orchestrator/orchestratorModeStore', () => ({
  getInstanceId: () => mockGetInstanceId(),
  getPairingCode: () => mockGetPairingCode(),
}))

import { handleHandshakeRPC, setSSOSessionProvider, _resetSSOSessionProvider } from '../ipc'
import { buildTestSession } from '../sessionFactory'
import { createHandshakeTestDb } from './handshakeTestDb'
import { migrateIngestionTables } from '../../ingestion/persistenceDb'
import { insertHandshakeRecord as insertRecordRaw, getHandshakeRecord } from '../db'
import { setHandshakeV4Local } from '../peerKeyPins'
import { HandshakeState } from '../types'
import type { HandshakeRecord, TierDecision } from '../types'
import {
  checkInternalAcceptPairingCode,
  INTERNAL_ENDPOINT_ERROR_CODES,
} from '../../../../../../packages/shared/src/handshake/internalEndpointValidation'

const HS = 'hs-int-accept-code'

function minimalTier(): TierDecision {
  return {
    claimedTier: null,
    computedTier: 'pro',
    effectiveTier: 'pro',
    signals: { plan: 'pro', hardwareAttestation: null, dnsVerification: null, wrStampStatus: null },
    downgraded: false,
  }
}

function internalPendingRecord(overrides: Partial<HandshakeRecord> = {}): HandshakeRecord {
  return {
    handshake_id: HS,
    relationship_id: 'rel:testacceptcode',
    state: HandshakeState.PENDING_REVIEW,
    initiator: { email: 'user-int@test.com', wrdesk_user_id: 'user-int', iss: 'https://auth', sub: 'user-int' },
    acceptor: null,
    local_role: 'acceptor',
    sharing_mode: null,
    reciprocal_allowed: true,
    tier_snapshot: minimalTier(),
    current_tier_signals: { plan: 'pro', hardwareAttestation: null, dnsVerification: null, wrStampStatus: null },
    last_seq_sent: 0,
    last_seq_received: 0,
    last_capsule_hash_sent: '',
    last_capsule_hash_received: 'a'.repeat(64),
    effective_policy: {
      allowedScopes: ['*'],
      effectiveTier: 'pro',
      allowsCloudEscalation: false,
      allowsExport: false,
      onRevocationDeleteBlocks: false,
      effectiveExternalProcessing: 'none',
      reciprocalAllowed: true,
      effectiveSharingModes: ['receive-only', 'reciprocal'],
    },
    external_processing: 'none',
    created_at: new Date().toISOString(),
    activated_at: null,
    expires_at: new Date(Date.now() + 86400000).toISOString(),
    revoked_at: null,
    revocation_source: null,
    initiator_wrdesk_policy_hash: 'p',
    initiator_wrdesk_policy_version: '1',
    acceptor_wrdesk_policy_hash: null,
    acceptor_wrdesk_policy_version: null,
    initiator_context_commitment: null,
    acceptor_context_commitment: null,
    p2p_endpoint: null,
    counterparty_p2p_token: null,
    counterparty_public_key: 'a'.repeat(64),
    receiver_email: 'user-int@test.com',
    same_principal: true,
    initiator_coordination_device_id: 'initiator-orch-1',
    initiator_device_role: 'host',
    initiator_device_name: 'HostComputer',
    // Pairing-code-routed capsule: no receiver device id, only the code.
    internal_peer_device_id: null,
    internal_peer_pairing_code: '123456',
    ...overrides,
  } as HandshakeRecord
}

function setup(record: HandshakeRecord) {
  const db = createHandshakeTestDb()
  migrateIngestionTables(db)
  setSSOSessionProvider(() => buildTestSession({ wrdesk_user_id: 'user-int', email: 'user-int@test.com', sub: 'user-int' }))
  insertRecordRaw(db, record)
  setHandshakeV4Local(db, record.handshake_id, { initiate_core_hash: 'a'.repeat(64) })
  // The fixture is what the tests below claim it is.
  const stored = getHandshakeRecord(db, record.handshake_id)
  expect(stored?.internal_peer_pairing_code).toBe(record.internal_peer_pairing_code)
  expect(stored?.acceptor_coordination_device_id ?? null).toBeNull()
  return db
}

async function accept(db: unknown) {
  return (await handleHandshakeRPC(
    'handshake.accept',
    { handshake_id: HS, sharing_mode: 'receive-only', fromAccountId: '', device_role: 'sandbox', device_name: 'SandboxComputer' },
    db,
  )) as { success?: boolean; error?: string }
}

describe('checkInternalAcceptPairingCode', () => {
  test('match: the capsule code equals this device code', () => {
    expect(checkInternalAcceptPairingCode('482917', '482917')).toEqual({ ok: true })
  })

  test('mismatch names both codes and says the capsule was created for a different device', () => {
    const r = checkInternalAcceptPairingCode('482917', '111222')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe(INTERNAL_ENDPOINT_ERROR_CODES.INTERNAL_PEER_DEVICE_MISMATCH)
    expect(r.error.startsWith('INTERNAL_PEER_DEVICE_MISMATCH: ')).toBe(true)
    expect(r.error).toContain('482-917')
    expect(r.error).toContain('111-222')
    expect(r.error).toContain('created for a different device')
  })

  test('local code unavailable fails visibly and names the expected code', () => {
    for (const local of [undefined, null, '', '12345', 'abcdef']) {
      const r = checkInternalAcceptPairingCode('482917', local as string | undefined)
      expect(r.ok).toBe(false)
      if (r.ok) continue
      expect(r.code).toBe(INTERNAL_ENDPOINT_ERROR_CODES.INTERNAL_LOCAL_PAIRING_CODE_UNAVAILABLE)
      expect(r.error).toContain('482-917')
      expect(r.error).toContain('Settings → Orchestrator mode')
    }
  })

  test('a malformed capsule code never matches', () => {
    const r = checkInternalAcceptPairingCode('48291', '048291')
    expect(r.ok).toBe(false)
  })
})

describe('handshake.accept — pairing code compared with getLocalPairingCode()', () => {
  beforeEach(() => {
    _resetSSOSessionProvider()
    mockGetInstanceId.mockReturnValue('acceptor-orch-1')
    mockGetPairingCode.mockReset()
  })

  test('match: the accept passes the peer-device check without a typed code', async () => {
    mockGetPairingCode.mockReturnValue('123456')
    const db = setup(internalPendingRecord())
    const r = await accept(db)
    expect(String(r.error ?? '')).not.toContain('INTERNAL_PEER_DEVICE_MISMATCH')
    expect(String(r.error ?? '')).not.toContain('INTERNAL_LOCAL_PAIRING_CODE_UNAVAILABLE')
    expect(String(r.error ?? '')).not.toContain('INTERNAL_PAIRING_CODE_INVALID')
    // The step right after the check ran: the acceptor identity was written to the row.
    expect(getHandshakeRecord(db as never, HS)?.acceptor_coordination_device_id).toBe('acceptor-orch-1')
  })

  test('mismatch: refused, both codes named, the row is not touched', async () => {
    mockGetPairingCode.mockReturnValue('654321')
    const db = setup(internalPendingRecord())
    const r = await accept(db)
    expect(r.success).toBe(false)
    expect(r.error).toContain('INTERNAL_PEER_DEVICE_MISMATCH')
    expect(r.error).toContain('123-456')
    expect(r.error).toContain('654-321')
    const row = getHandshakeRecord(db as never, HS)
    expect(row?.state).toBe(HandshakeState.PENDING_REVIEW)
    expect(row?.acceptor_coordination_device_id ?? null).toBeNull()
  })

  test('local code unavailable: refused visibly, the row is not touched', async () => {
    mockGetPairingCode.mockImplementation(() => {
      throw new Error('orchestrator store unavailable')
    })
    const db = setup(internalPendingRecord())
    const r = await accept(db)
    expect(r.success).toBe(false)
    expect(r.error).toContain('INTERNAL_LOCAL_PAIRING_CODE_UNAVAILABLE')
    expect(r.error).toContain('123-456')
    const row = getHandshakeRecord(db as never, HS)
    expect(row?.state).toBe(HandshakeState.PENDING_REVIEW)
    expect(row?.acceptor_coordination_device_id ?? null).toBeNull()
  })

  test('legacy capsule without a pairing code keeps the internal_peer_device_id check', async () => {
    mockGetPairingCode.mockReturnValue('123456')
    const db = setup(internalPendingRecord({ internal_peer_pairing_code: null, internal_peer_device_id: 'some-other-device' }))
    const r = await accept(db)
    expect(r.success).toBe(false)
    expect(r.error).toContain('INTERNAL_PEER_DEVICE_MISMATCH')
    expect(r.error).toContain('created for a different device')
  })
})

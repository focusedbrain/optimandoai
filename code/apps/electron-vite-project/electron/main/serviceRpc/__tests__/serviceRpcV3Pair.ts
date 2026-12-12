/**
 * TEST-ONLY: two handshake ledgers (sandbox side, host side) for one internal handshake, each with
 * its own WR-SIG/1 + WR-KEM/1 key sets and the peer's public sets pinned crosswise, as a completed
 * v4 handshake leaves them. No legacy X25519 material is present on either row.
 */
import Database from 'better-sqlite3'

import { insertHandshakeRecord, migrateHandshakeTables } from '../../handshake/db'
import { createHandshakeHybridKeys } from '../../handshake/hybridKeyStore'
import { pinPeerKeys } from '../../handshake/peerKeyPins'
import { buildActiveHandshakeRecord } from '../../handshake/__tests__/helpers'

export const PAIR_HID = 'hs-svc-rpc-v3'
export const SANDBOX_DEVICE = 'dev-sandbox-1'
export const HOST_DEVICE = 'dev-host-1'

export interface ServiceRpcV3Pair {
  sandboxDb: any
  hostDb: any
}

/**
 * Record fields that make the pair an eligible internal same-principal Host ↔ Sandbox row
 * (internalInference/policy: same_principal, matching identities, complete coordination identity).
 * Pass to makeServiceRpcV3Pair when a flow handler runs the pair policy gates.
 */
export const SAME_PRINCIPAL_PAIR_OVERRIDES: Readonly<Record<string, unknown>> = {
  same_principal: true,
  initiator: { email: 'local@wrdesk.com', wrdesk_user_id: 'local-user-001', iss: 'https://auth.wrdesk.com', sub: 'sub-local-001' },
  acceptor: { email: 'local@wrdesk.com', wrdesk_user_id: 'local-user-001', iss: 'https://auth.wrdesk.com', sub: 'sub-local-001' },
  // Recomputed on insert (handshake/internalPersistence): needs both coordination ids, roles and names.
  initiator_device_name: 'host-pc',
  acceptor_device_name: 'sandbox-pc',
}

function ledger(localRole: 'initiator' | 'acceptor', overrides: Readonly<Record<string, unknown>> = {}): any {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrateHandshakeTables(db)
  insertHandshakeRecord(
    db,
    buildActiveHandshakeRecord({
      handshake_id: PAIR_HID,
      local_role: localRole,
      handshake_type: 'internal',
      initiator_coordination_device_id: HOST_DEVICE,
      acceptor_coordination_device_id: SANDBOX_DEVICE,
      initiator_device_role: 'host',
      acceptor_device_role: 'sandbox',
      peer_x25519_public_key_b64: null,
      ...overrides,
    } as any),
  )
  return db
}

/**
 * Host = initiator, sandbox = acceptor; keys generated per side and pinned on the other side.
 * `overrides` are applied to the handshake row on both ledgers (e.g. SAME_PRINCIPAL_PAIR_OVERRIDES).
 */
export function makeServiceRpcV3Pair(overrides: Readonly<Record<string, unknown>> = {}): ServiceRpcV3Pair {
  const hostDb = ledger('initiator', overrides)
  const sandboxDb = ledger('acceptor', overrides)
  const hostKeys = createHandshakeHybridKeys(hostDb, PAIR_HID)
  const sandboxKeys = createHandshakeHybridKeys(sandboxDb, PAIR_HID)
  if (pinPeerKeys(hostDb, PAIR_HID, sandboxKeys) !== 'pinned') throw new Error('pin on host failed')
  if (pinPeerKeys(sandboxDb, PAIR_HID, hostKeys) !== 'pinned') throw new Error('pin on sandbox failed')
  return { sandboxDb, hostDb }
}

/** A third, unrelated key set (for wrong-recipient cases). */
export function makeStrangerKeys(): ReturnType<typeof createHandshakeHybridKeys> {
  const db = ledger('initiator')
  return createHandshakeHybridKeys(db, PAIR_HID)
}

export function hostAiRequestInner(requestId = 'req-1'): Record<string, unknown> {
  return {
    type: 'host_ai_inference_request_v1',
    schema_version: 1,
    request_id: requestId,
    handshake_id: PAIR_HID,
    sender_device_id: SANDBOX_DEVICE,
    receiver_device_id: HOST_DEVICE,
    messages: [{ role: 'user', content: 'hi' }],
    created_at: new Date().toISOString(),
  }
}

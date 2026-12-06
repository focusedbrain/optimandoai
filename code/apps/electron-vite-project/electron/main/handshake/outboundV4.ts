/**
 * Handshake v4 emission (design 3.3, 4.2): every handshake capsule leaves this device as a signed
 * v4 wire. The capsule builders still assemble the flat fields; emitHandshakeV4() fixes the
 * per-sender chain values, applies the routing fields that transports used to add after the fact
 * (they would now break the signature), and signs.
 *
 * Chain (one per sender):
 *   initiate, accept  seq 0, prev_core_hash null
 *   later             seq = last_seq_sent + 1, prev_core_hash = last_capsule_hash_sent
 * The caller commits the sent chain with commitSentV4() once the capsule has been handed to a
 * transport (queued, mailed, or returned for download), so a capsule that never left does not
 * advance the chain.
 */
import { buildWireV4, type BuiltWireV4 } from './coreV4'
import { createHandshakeHybridKeys, getHandshakeHybridPublicKeys } from './hybridKeyStore'
import { getHandshakePins, setHandshakeV4Local } from './peerKeyPins'
import { getHandshakeRecord } from './db'
import { applyContextSyncInternalRoutingFromRecord } from './internalRelayOutboundGuards'
import { getCanonicalRelayDeviceId } from '../p2p/relayDeviceBinding'

export interface EmittedV4 extends BuiltWireV4 {
  seq: number
  handshakeId: string
}

export class HandshakeEmitError extends Error {
  constructor(
    readonly code: 'NO_DB' | 'NO_RECORD' | 'NO_CHAIN_ANCHOR' | 'NO_INITIATE_HASH' | 'BAD_CAPSULE',
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'HandshakeEmitError'
  }
}

/** This side's key sets for the handshake; created on first use (initiate or accept). */
export function ensureLocalHybridKeys(db: any, handshakeId: string) {
  return getHandshakeHybridPublicKeys(db, handshakeId) ?? createHandshakeHybridKeys(db, handshakeId)
}

const HEX64 = /^[0-9a-f]{64}$/

export function emitHandshakeV4(db: any, capsule: object): EmittedV4 {
  if (!db) throw new HandshakeEmitError('NO_DB', 'a database is required to sign handshake capsules')
  const flat: Record<string, unknown> = { ...(capsule as Record<string, unknown>) }
  const type = flat.capsule_type
  const handshakeId = typeof flat.handshake_id === 'string' ? flat.handshake_id : ''
  if (typeof type !== 'string' || !handshakeId) throw new HandshakeEmitError('BAD_CAPSULE', 'capsule_type and handshake_id required')
  const firstContact = type === 'initiate' || type === 'accept'

  // Routing fields the coordination relay reads; set before signing, never by a transport.
  try {
    const dev = getCanonicalRelayDeviceId()
    if (dev) flat.sender_device_id = dev
  } catch {
    /* Vitest / non-Electron: no orchestrator store */
  }
  applyContextSyncInternalRoutingFromRecord(db, handshakeId, flat)

  let seq = 0
  let prevCoreHash: string | null = null
  let initiateCoreHash: string | undefined
  if (firstContact) {
    ensureLocalHybridKeys(db, handshakeId)
    if (type === 'accept') {
      initiateCoreHash = getHandshakePins(db, handshakeId)?.initiate_core_hash ?? undefined
      if (!initiateCoreHash) throw new HandshakeEmitError('NO_INITIATE_HASH', 'no initiate hash recorded for this handshake')
    }
  } else {
    const record = getHandshakeRecord(db, handshakeId)
    if (!record) throw new HandshakeEmitError('NO_RECORD', 'handshake not found')
    const last = record.last_capsule_hash_sent ?? ''
    if (!HEX64.test(last)) throw new HandshakeEmitError('NO_CHAIN_ANCHOR', 'no sent core to chain from')
    seq = (record.last_seq_sent ?? 0) + 1
    prevCoreHash = last
  }
  flat.seq = seq

  const built = buildWireV4(db, flat, { prevCoreHash, initiateCoreHash })
  return { ...built, seq, handshakeId }
}

/**
 * Record a capsule as sent: the chain advances to it. Never moves backwards. On first contact it
 * also records this side's kids, and on initiate the hash the accept must bind.
 */
export function commitSentV4(db: any, e: EmittedV4): void {
  db.prepare(
    'UPDATE handshakes SET last_seq_sent = ?, last_capsule_hash_sent = ? WHERE handshake_id = ? AND last_seq_sent <= ?',
  ).run(e.seq, e.coreHash, e.handshakeId, e.seq)
  const type = e.wire.capsule_type
  if (type === 'initiate' || type === 'accept') {
    setHandshakeV4Local(db, e.handshakeId, {
      local_sig_kid: e.sigKid,
      local_kem_kid: e.kemKid,
      ...(type === 'initiate' ? { initiate_core_hash: e.coreHash } : {}),
    })
  }
}

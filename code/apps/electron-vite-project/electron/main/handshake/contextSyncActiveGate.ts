/**
 * Single source of truth: ACCEPTED → ACTIVE on **inbound** `handshake-context-sync` (see
 * `buildContextSyncRecord` in enforcement). Kept in a small module for regression tests
 * and to avoid import cycles.
 */

import type { HandshakeRecord } from './types'
import { HandshakeState } from './types'

export function getNextStateAfterInboundContextSync(
  existing: HandshakeRecord,
  incomingContextSyncSeq: number,
): HandshakeState {
  const receivedContextSync = existing.state === HandshakeState.ACCEPTED && incomingContextSyncSeq >= 1
  const ownDurableContextSyncEnqueued = (existing.last_seq_sent ?? 0) >= 1
  if (receivedContextSync && ownDurableContextSyncEnqueued) {
    return HandshakeState.ACTIVE
  }
  return existing.state
}

/** Error text prefix for a handshake that would become (or is) usable without the peer's keys. */
export const PEER_KEYS_MISSING = 'PEER_KEYS_MISSING'

/** Which of the peer's two public keys (X25519, ML-KEM-768) the row lacks; empty when both are there. */
export function missingPeerKeys(
  r: Pick<HandshakeRecord, 'peer_x25519_public_key_b64' | 'peer_mlkem768_public_key_b64'>,
): Array<'x25519' | 'mlkem768'> {
  const missing: Array<'x25519' | 'mlkem768'> = []
  if (!r.peer_x25519_public_key_b64?.trim()) missing.push('x25519')
  if (!r.peer_mlkem768_public_key_b64?.trim()) missing.push('mlkem768')
  return missing
}

/** User-facing cause and next step (shown on the handshake row as its step issue). */
export function peerKeysMissingMessage(missing: ReadonlyArray<string>): string {
  return (
    `The other device's encryption keys did not arrive (${missing.join(', ')} missing), ` +
    'so this handshake cannot carry private messages. Delete it and establish it again.'
  )
}

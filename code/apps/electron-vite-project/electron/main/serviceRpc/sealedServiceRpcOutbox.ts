/**
 * Sender side of the sealed service RPC v3 reject path.
 *
 * A receiver that cannot open a capsule, or refuses it without a sealed answer, sends the relay a
 * `beap_ingest_ack` with `status:"error"`, a typed `reason_code` and `row_id` = the envelope's
 * `message_id`. The relay forwards it, identity-bound, to the sender device. Here the sender maps
 * that `message_id` back to the flow that sent it, so the failure reaches the user-facing surface
 * instead of ending in a timeout.
 *
 * Every sealed send is tracked from just before the relay POST until its envelope expires.
 */

import type { SealedServiceRpcEnvelope, ServiceRpcPurpose } from './sealedServiceRpc'

const L = '[SEALED_RPC_OUT]'

/** A typed code as it may arrive from the peer: upper-case, digits and underscores, bounded. */
const REASON_CODE_RE = /^[A-Z][A-Z0-9_]{1,79}$/

export type SealedServiceRpcRejection = {
  readonly handshakeId: string
  readonly messageId: string
  readonly purpose: ServiceRpcPurpose
  readonly code: string
}

type Tracked = {
  handshakeId: string
  purpose: ServiceRpcPurpose
  onRejected?: (r: SealedServiceRpcRejection) => void
  timer: ReturnType<typeof setTimeout>
}

const tracked = new Map<string, Tracked>()

export function isSealedServiceRpcReasonCode(code: unknown): code is string {
  return typeof code === 'string' && REASON_CODE_RE.test(code)
}

/**
 * Track a sealed envelope before it is posted. `onRejected` runs once if the peer rejects it;
 * without one, the rejection is logged as an error with its code (never dropped silently).
 */
export function trackSealedServiceRpcSend(
  envelope: Pick<SealedServiceRpcEnvelope, 'handshake_id' | 'message_id' | 'purpose' | 'expires_at'>,
  onRejected?: (r: SealedServiceRpcRejection) => void,
  now: number = Date.now(),
): void {
  untrackSealedServiceRpcSend(envelope.message_id)
  const ttl = Math.max(1_000, envelope.expires_at - now + 60_000)
  const timer = setTimeout(() => tracked.delete(envelope.message_id), ttl)
  if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref()
  tracked.set(envelope.message_id, {
    handshakeId: envelope.handshake_id,
    purpose: envelope.purpose,
    onRejected,
    timer,
  })
}

/** Stop tracking (the POST failed, or the flow finished). */
export function untrackSealedServiceRpcSend(messageId: string): void {
  const t = tracked.get(messageId)
  if (!t) return
  clearTimeout(t.timer)
  tracked.delete(messageId)
}

/**
 * A `beap_ingest_ack` with `status:"error"` arrived. Returns true when `rowId` names a tracked
 * sealed send of this handshake (the rejection is then handled here), false otherwise.
 */
export function handleSealedServiceRpcRejection(handshakeId: string, rowId: string, reasonCode: unknown): boolean {
  const t = tracked.get(rowId)
  if (!t || t.handshakeId !== handshakeId) return false
  clearTimeout(t.timer)
  tracked.delete(rowId)
  const code = isSealedServiceRpcReasonCode(reasonCode) ? reasonCode : 'E_SEALED_RPC_REJECTED_BY_PEER'
  const r: SealedServiceRpcRejection = { handshakeId, messageId: rowId, purpose: t.purpose, code }
  console.error(`${L} rejected_by_peer code=${code} purpose=${t.purpose} handshake=${handshakeId} message_id=${rowId}`)
  if (t.onRejected) {
    try {
      t.onRejected(r)
    } catch (e) {
      console.error(`${L} rejection_handler_failed message_id=${rowId} reason=${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return true
}

/** @internal */
export function _resetSealedServiceRpcOutboxForTests(): void {
  for (const t of tracked.values()) clearTimeout(t.timer)
  tracked.clear()
}

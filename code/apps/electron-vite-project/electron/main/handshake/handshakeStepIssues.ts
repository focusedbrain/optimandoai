/**
 * Step issues — a handshake step that failed in the background (after the RPC
 * already returned) and that nothing else reports to the user.
 *
 * The post-accept relay steps (registration, accept enqueue, context_sync
 * enqueue) run after `handshake.accept` has returned, so their failures cannot
 * be part of the RPC result. They are recorded here per handshake and carried
 * on the handshake view (`step_issue`) so the row and the detail name the cause
 * and the next step. A later success of the same step clears it.
 *
 * Kept in memory: it describes the current run of this device. Steps whose
 * failure must survive a restart (outbound queue rows, context_sync_pending)
 * are persisted by their own owners and shown from there.
 */

export type HandshakeStepName =
  | 'accept_relay_registration'
  | 'accept_delivery'
  | 'context_sync'
  | 'post_accept'
  /** H2: the initiator refused a received accept because its privacy block is invalid. */
  | 'accept_privacy'
  /** The peer's X25519 / ML-KEM-768 public keys are missing: the handshake must not become ACTIVE. */
  | 'peer_keys'

export interface HandshakeStepIssue {
  step: HandshakeStepName
  /** User-facing: cause and next step. */
  message: string
  at: string
}

const issues = new Map<string, HandshakeStepIssue>()

export function recordHandshakeStepIssue(handshakeId: string, step: HandshakeStepName, message: string): void {
  if (!handshakeId) return
  issues.set(handshakeId, { step, message, at: new Date().toISOString() })
  console.warn('[HANDSHAKE][STEP_ISSUE]', JSON.stringify({ handshake_id: handshakeId, step, message }))
}

/** Clears the issue when the same step (or any step, if omitted) succeeds later. */
export function clearHandshakeStepIssue(handshakeId: string, step?: HandshakeStepName): void {
  const cur = issues.get(handshakeId)
  if (!cur) return
  if (!step || cur.step === step) issues.delete(handshakeId)
}

export function getHandshakeStepIssue(handshakeId: string): HandshakeStepIssue | null {
  return issues.get(handshakeId) ?? null
}

/** Test-only. */
export function _resetHandshakeStepIssuesForTests(): void {
  issues.clear()
}

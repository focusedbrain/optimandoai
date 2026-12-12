/**
 * Coordination Service — Pairing-code registry
 *
 * Maps a per-user 6-digit pairing code (string of decimal digits, e.g. "482917")
 * to the device's `instance_id` for handshake routing.
 *
 * Scope:
 *   - Codes are unique per (user_id, pairing_code).
 *   - A device (user_id, instance_id) "owns" at most one code at a time —
 *     `registerPairingCode` removes any prior code for the same device before
 *     inserting the new one. This is what makes regeneration invalidate the
 *     old code.
 *   - Cross-user collisions are allowed: two different users may both hold
 *     the code "482917"; lookups are always scoped to `user_id`.
 *
 * Persistence: the PostgreSQL store (postgresRelayStore.ts, table relay.pairing_code); this module
 * holds the input rules.
 *
 * IDENTIFIER-CLASS CARVE-OUT (3B.6) — deliberately outside P11, and NOT a
 * template for the WRC resolution client's caches.
 *
 * A pairing code is a short-lived, per-user, REASSIGNABLE routing token: it is
 * deleted on regeneration, may collide across users, and means nothing outside
 * one account. That is why this registry deletes rows and reuses values, which
 * would be a defect anywhere near a WR publisher part.
 *
 * A WR publisher part is the opposite on every axis: globally unique, randomly
 * assigned, collision-checked, and recorded insert-only in an append-only
 * ledger with no DELETE path in schema or code, never reassigned (WRC Registry
 * API Contract §1.2). The client-side stores under
 * `electron/main/wrc/resolvedRecordStore.ts` are caches of that ledger and may
 * be evicted, but the epoch floor they carry only ever moves upward.
 *
 * Do not consolidate the two: they share a shape and nothing else. See the
 * matching boundary note in `@repo/ingestion-core`'s `wrCode.ts`.
 */

export interface PairingCodeEntry {
  user_id: string
  pairing_code: string
  instance_id: string
  device_name: string
  created_at: string
}

/** Result of `registerPairingCode`. */
export type RegisterResult =
  | { status: 'inserted' }
  | { status: 'idempotent' }
  | { status: 'collision' }

const DIGIT_RE = /^[0-9]{6}$/

/** A registration with these inputs can succeed (otherwise it is answered as a collision). */
export function pairingRegistrationInputOk(userId: string, instanceId: string, pairingCode: string): boolean {
  return Boolean(userId.trim() && instanceId.trim() && DIGIT_RE.test(pairingCode))
}

/** A lookup with these inputs can match (otherwise it is answered as no match). */
export function pairingLookupInputOk(userId: string, pairingCode: string): boolean {
  return Boolean(userId.trim() && DIGIT_RE.test(pairingCode))
}

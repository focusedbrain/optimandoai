/**
 * Coordination Service — Handshake registry
 * Tracks which handshakes exist and who can send.
 * Authoritative state lives in storage adapter.
 *
 * Identity binding is full-claim [VII.3.8–3.10] via the shared guard
 * (@repo/ingestion-core): each principal side is bound as (sub, iss). Legacy
 * rows without a recorded issuer keep working on sub alone and lazily bind
 * their issuer on the next register-handshake from that principal ("re-register
 * on next client contact"); once recorded, an issuer is immutable for the row.
 */

import { fullClaimIdentityMatch } from '@repo/ingestion-core'
import type { StoreAdapter } from './store.js'
import { isEmailRoute } from './emailRoute.js'

export interface HandshakeEntry {
  handshake_id: string
  initiator_user_id: string
  acceptor_user_id: string
  initiator_device_id: string | null
  acceptor_device_id: string | null
  /** Optional audit / ops (same-principal internal) */
  initiator_device_role: string | null
  acceptor_device_role: string | null
  initiator_device_name: string | null
  acceptor_device_name: string | null
  /** OIDC issuer per side — NULL on legacy rows until lazy backfill. */
  initiator_iss: string | null
  acceptor_iss: string | null
  created_at: string
}

export type RecipientRoute = { userId: string; deviceId: string | null }

/** Authenticated caller identity from the validated OIDC token. */
export interface CallerIdentity {
  sub: string
  iss: string
  /** Fingerprints of the caller's verified address (D-A); empty when it has none. */
  emailRoutes?: readonly string[]
  emailVerified?: boolean
}

export type RegisterHandshakeResult =
  | { ok: true }
  | { ok: false; reason: 'issuer_mismatch' | 'email_not_verified' | 'email_route_mismatch' }

/**
 * Decision D-A: the value a registration leaves on one side of a row.
 * - An e-mail route (fingerprint) is replaced by an account id. When the caller claims that side as
 *   its own account, its verified address must have that fingerprint; otherwise a typed refusal.
 * - An account id is never replaced by an e-mail route (the route is dropped).
 * - Otherwise the new value wins, as before.
 */
export function resolveRegisteredSide(
  existing: string | null | undefined,
  incoming: string,
  caller: CallerIdentity | undefined,
):
  | { ok: true; value: string; matchedEmailRoute: boolean }
  | { ok: false; reason: 'email_not_verified' | 'email_route_mismatch' } {
  if (!existing || existing === incoming) return { ok: true, value: incoming, matchedEmailRoute: false }
  const existingIsRoute = isEmailRoute(existing)
  const incomingIsRoute = isEmailRoute(incoming)
  if (!existingIsRoute && incomingIsRoute) return { ok: true, value: existing, matchedEmailRoute: false }
  if (existingIsRoute && !incomingIsRoute) {
    if (caller?.sub && incoming === caller.sub) {
      if (!caller.emailVerified) return { ok: false, reason: 'email_not_verified' }
      if (!caller.emailRoutes?.includes(existing)) return { ok: false, reason: 'email_route_mismatch' }
    }
    return { ok: true, value: incoming, matchedEmailRoute: true }
  }
  return { ok: true, value: incoming, matchedEmailRoute: false }
}

/**
 * Full-claim check of an authenticated caller against one registry side.
 * Sub must match; when the side has a recorded issuer, it must match too.
 * A NULL recorded issuer is a legacy binding (matches on sub, flagged
 * incomplete by the guard — acceptable until the next re-registration binds it).
 */
function callerMatchesSide(
  caller: { sub: string; iss?: string | null },
  sideUserId: string,
  sideIss: string | null,
): boolean {
  return fullClaimIdentityMatch(
    { sub: caller.sub, iss: caller.iss ?? null },
    { sub: sideUserId, iss: sideIss },
  ).ok
}

// ── Pure decisions over one registry row (the same for every store) ─────────────

/**
 * The issuer recorded for the caller's side of an existing row conflicts with the caller's
 * issuer (registration is then refused: a recorded issuer is immutable).
 */
export function issuerConflict(existing: HandshakeEntry | null, caller: CallerIdentity | undefined): boolean {
  const callerIss = caller?.iss?.trim() || null
  const callerSub = caller?.sub?.trim() || null
  if (!existing || !callerSub || !callerIss) return false
  const recordedForCaller =
    (existing.initiator_user_id === callerSub ? existing.initiator_iss : null) ??
    (existing.acceptor_user_id === callerSub ? existing.acceptor_iss : null)
  return Boolean(recordedForCaller && recordedForCaller !== callerIss)
}

/** The issuer stamped onto each side by a registration from this caller (lazy backfill). */
export function issuersForRegistration(
  initiatorUserId: string,
  acceptorUserId: string,
  caller: CallerIdentity | undefined,
): { initiatorIss: string | null; acceptorIss: string | null } {
  const callerIss = caller?.iss?.trim() || null
  const callerSub = caller?.sub?.trim() || null
  return {
    initiatorIss: callerSub && callerSub === initiatorUserId ? callerIss : null,
    acceptorIss: callerSub && callerSub === acceptorUserId ? callerIss : null,
  }
}

export function recipientForSender(
  h: HandshakeEntry | null,
  senderUserId: string,
  senderDeviceId?: string,
  senderIss?: string | null,
): RecipientRoute | null {
  if (!h) return null

  if (h.initiator_user_id === h.acceptor_user_id) {
    if (!callerMatchesSide({ sub: senderUserId, iss: senderIss }, h.initiator_user_id, h.initiator_iss) &&
        !callerMatchesSide({ sub: senderUserId, iss: senderIss }, h.acceptor_user_id, h.acceptor_iss)) {
      return null
    }
    const idI = (h.initiator_device_id ?? '').trim()
    const idA = (h.acceptor_device_id ?? '').trim()
    if (!idI || !idA || idI === idA) {
      return null
    }
    const sd = (senderDeviceId ?? '').trim()
    if (!sd) {
      return null
    }
    if (sd === idI) {
      return { userId: h.acceptor_user_id, deviceId: idA }
    }
    if (sd === idA) {
      return { userId: h.initiator_user_id, deviceId: idI }
    }
    return null
  }

  if (callerMatchesSide({ sub: senderUserId, iss: senderIss }, h.initiator_user_id, h.initiator_iss)) {
    return { userId: h.acceptor_user_id, deviceId: h.acceptor_device_id }
  }
  if (callerMatchesSide({ sub: senderUserId, iss: senderIss }, h.acceptor_user_id, h.acceptor_iss)) {
    return { userId: h.initiator_user_id, deviceId: h.initiator_device_id }
  }
  return null
}

export function senderAuthorized(h: HandshakeEntry | null, senderUserId: string, senderIss?: string | null): boolean {
  if (!h) return false
  return (
    callerMatchesSide({ sub: senderUserId, iss: senderIss }, h.initiator_user_id, h.initiator_iss) ||
    callerMatchesSide({ sub: senderUserId, iss: senderIss }, h.acceptor_user_id, h.acceptor_iss)
  )
}

export function identityMatchesPrincipal(
  h: HandshakeEntry | null,
  identity: { sub: string; iss?: string | null },
): boolean {
  if (!h) return false
  return (
    callerMatchesSide(identity, h.initiator_user_id, h.initiator_iss) ||
    callerMatchesSide(identity, h.acceptor_user_id, h.acceptor_iss)
  )
}

export function deviceRoleForSender(
  h: HandshakeEntry | null,
  senderDeviceId: string | undefined | null,
): 'host' | 'sandbox' | null {
  const sd = (senderDeviceId ?? '').trim()
  if (!sd || !h) return null
  const normalizeRole = (r: string | null): 'host' | 'sandbox' | null =>
    r === 'host' || r === 'sandbox' ? r : null
  if ((h.initiator_device_id ?? '').trim() === sd) return normalizeRole(h.initiator_device_role)
  if ((h.acceptor_device_id ?? '').trim() === sd) return normalizeRole(h.acceptor_device_role)
  return null
}

export interface HandshakeRegistryAdapter {
  registerHandshake(
    handshakeId: string,
    initiatorUserId: string,
    acceptorUserId: string,
    /** Ignored: the relay never stores an e-mail address (D-A). Kept for the positional signature until SQLite is removed. */
    initiatorEmail?: string,
    /** Ignored, see initiatorEmail. */
    acceptorEmail?: string,
    initiatorDeviceId?: string,
    acceptorDeviceId?: string,
    initiatorDeviceRole?: string,
    acceptorDeviceRole?: string,
    initiatorDeviceName?: string,
    acceptorDeviceName?: string,
    /**
     * Authenticated caller — stamps the issuer onto the side(s) whose user id
     * equals the caller's sub (lazy backfill; first recorded issuer wins).
     * Registration is refused when the caller's issuer conflicts with an
     * already-recorded issuer for their side.
     */
    callerIdentity?: CallerIdentity,
  ): RegisterHandshakeResult
  /** @internal exposed for relay capsule validation */
  getHandshake(handshakeId: string): HandshakeEntry | null
  getRecipientForSender(
    handshakeId: string,
    senderUserId: string,
    senderDeviceId?: string,
    senderIss?: string | null,
  ): RecipientRoute | null
  isSenderAuthorized(handshakeId: string, senderUserId: string, senderIss?: string | null): boolean
  /**
   * Full-claim check of an authenticated identity against the side of the
   * registry row it claims to be (by sub). Used by the beap_ingest_ack binding.
   */
  identityMatchesRegisteredPrincipal(
    handshakeId: string,
    identity: { sub: string; iss?: string | null },
  ): boolean
  /**
   * Resolve the device role ('host' | 'sandbox') for the given sender device id
   * within a handshake row, by matching it against the stored initiator/acceptor
   * device ids. Returns null when the row, the device id, or its role is unknown.
   * Used by the coordination ingress backstop to refuse data-plane capsules from a
   * sandbox-role device while permitting its control-plane / plumbing capsules.
   */
  getDeviceRoleForSender(
    handshakeId: string,
    senderDeviceId: string | undefined | null,
  ): 'host' | 'sandbox' | null
  /**
   * True iff a registry row exists for `handshakeId` and both user IDs are
   * identical — i.e. both endpoints belong to the same `wrdesk_user_id`.
   *
   * This is the relay's server-side authority for granting same-principal
   * unmetered BEAP transport (PR 3). The predicate reads only the registry;
   * it is not influenced by any client-supplied field. Returns `false` for
   * missing rows, mismatched IDs, or any read error — never throws.
   */
  isSamePrincipalHandshake(handshakeId: string): boolean
}

export function createHandshakeRegistry(store: StoreAdapter): HandshakeRegistryAdapter {
  return {
    registerHandshake(
      handshakeId: string,
      initiatorUserId: string,
      acceptorUserId: string,
      initiatorEmail?: string,
      acceptorEmail?: string,
      initiatorDeviceId?: string,
      acceptorDeviceId?: string,
      initiatorDeviceRole?: string,
      acceptorDeviceRole?: string,
      initiatorDeviceName?: string,
      acceptorDeviceName?: string,
      callerIdentity?: CallerIdentity,
    ): RegisterHandshakeResult {
      const db = store.getDb()
      const now = new Date().toISOString()

      const { initiatorIss, acceptorIss } = issuersForRegistration(initiatorUserId, acceptorUserId, callerIdentity)

      // Refuse re-registration under a conflicting issuer: a recorded issuer is
      // immutable for the life of the row (anti cross-realm sub collision).
      if (callerIdentity?.sub?.trim() && callerIdentity?.iss?.trim()) {
        if (issuerConflict(this.getHandshake(handshakeId), callerIdentity)) {
          return { ok: false, reason: 'issuer_mismatch' }
        }
      }
      void initiatorEmail
      void acceptorEmail
      // D-A: an e-mail route is replaced by an account id only for the matching verified address.
      const existing = this.getHandshake(handshakeId)
      const ini = resolveRegisteredSide(existing?.initiator_user_id, initiatorUserId, callerIdentity)
      if (!ini.ok) return { ok: false, reason: ini.reason }
      const acc = resolveRegisteredSide(existing?.acceptor_user_id, acceptorUserId, callerIdentity)
      if (!acc.ok) return { ok: false, reason: acc.reason }
      initiatorUserId = ini.value
      acceptorUserId = acc.value

      db.prepare(
        `INSERT INTO coordination_handshake_registry (
           handshake_id, initiator_user_id, acceptor_user_id,
           initiator_device_id, acceptor_device_id,
           initiator_device_role, acceptor_device_role,
           initiator_device_name, acceptor_device_name,
           initiator_iss, acceptor_iss,
           created_at, last_used_day
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(handshake_id) DO UPDATE SET
           initiator_user_id = COALESCE(excluded.initiator_user_id, coordination_handshake_registry.initiator_user_id),
           acceptor_user_id = COALESCE(excluded.acceptor_user_id, coordination_handshake_registry.acceptor_user_id),
           last_used_day = excluded.last_used_day,
           initiator_device_id = COALESCE(excluded.initiator_device_id, coordination_handshake_registry.initiator_device_id),
           acceptor_device_id = COALESCE(excluded.acceptor_device_id, coordination_handshake_registry.acceptor_device_id),
           initiator_device_role = COALESCE(excluded.initiator_device_role, coordination_handshake_registry.initiator_device_role),
           acceptor_device_role = COALESCE(excluded.acceptor_device_role, coordination_handshake_registry.acceptor_device_role),
           initiator_device_name = COALESCE(excluded.initiator_device_name, coordination_handshake_registry.initiator_device_name),
           acceptor_device_name = COALESCE(excluded.acceptor_device_name, coordination_handshake_registry.acceptor_device_name),
           initiator_iss = COALESCE(coordination_handshake_registry.initiator_iss, excluded.initiator_iss),
           acceptor_iss = COALESCE(coordination_handshake_registry.acceptor_iss, excluded.acceptor_iss)`,
      ).run(
        handshakeId,
        initiatorUserId,
        acceptorUserId,
        initiatorDeviceId ?? null,
        acceptorDeviceId ?? null,
        initiatorDeviceRole ?? null,
        acceptorDeviceRole ?? null,
        initiatorDeviceName ?? null,
        acceptorDeviceName ?? null,
        initiatorIss,
        acceptorIss,
        now,
        now.slice(0, 10),
      )
      return { ok: true }
    },

    getHandshake(handshakeId: string): HandshakeEntry | null {
      const db = store.getDb()
      const row = db.prepare(
        `SELECT handshake_id, initiator_user_id, acceptor_user_id,
                
                initiator_device_id, acceptor_device_id,
                initiator_device_role, acceptor_device_role,
                initiator_device_name, acceptor_device_name,
                initiator_iss, acceptor_iss,
                created_at FROM coordination_handshake_registry WHERE handshake_id = ?`,
      ).get(handshakeId) as HandshakeEntry | undefined
      return row ?? null
    },

    getRecipientForSender(
      handshakeId: string,
      senderUserId: string,
      senderDeviceId?: string,
      senderIss?: string | null,
    ): RecipientRoute | null {
      return recipientForSender(this.getHandshake(handshakeId), senderUserId, senderDeviceId, senderIss)
    },

    isSenderAuthorized(handshakeId: string, senderUserId: string, senderIss?: string | null): boolean {
      return senderAuthorized(this.getHandshake(handshakeId), senderUserId, senderIss)
    },

    identityMatchesRegisteredPrincipal(
      handshakeId: string,
      identity: { sub: string; iss?: string | null },
    ): boolean {
      return identityMatchesPrincipal(this.getHandshake(handshakeId), identity)
    },

    getDeviceRoleForSender(
      handshakeId: string,
      senderDeviceId: string | undefined | null,
    ): 'host' | 'sandbox' | null {
      if (!(senderDeviceId ?? '').trim()) return null
      return deviceRoleForSender(this.getHandshake(handshakeId), senderDeviceId)
    },

    isSamePrincipalHandshake(handshakeId: string): boolean {
      try {
        const h = this.getHandshake(handshakeId)
        return h !== null && h.initiator_user_id === h.acceptor_user_id
      } catch {
        return false
      }
    },
  }
}

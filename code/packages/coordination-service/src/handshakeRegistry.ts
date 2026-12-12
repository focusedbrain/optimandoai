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
 *
 * Who may create or change a row (decideRegistration, the same rule in both stores):
 * - Create: any authenticated caller named on one side (the route checks that); a side not known
 *   by its account yet is an e-mail fingerprint, open for INVITATION_OPEN_SECONDS.
 * - Change: only a party, i.e. an account already on one side, and only its own side (device id,
 *   role, name; the issuer once). An account id on a side is never replaced. What a party sends
 *   for the other side is not applied and is reported back (ignored_fields).
 * - Take an invited side: the account whose verified address has the side's fingerprint, while
 *   the invitation is open. After that the invitation is closed (typed refusal), until the
 *   initiator renews it.
 * - A closed handshake id (revoked, or a closed invitation removed after its keep period) is
 *   never registered again while its record is kept (CLOSED_HANDSHAKE_KEEP_SECONDS).
 */

import { createHash } from 'node:crypto'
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
  /** While a side is an e-mail fingerprint: when the invitation closes (ISO); otherwise null. */
  invitation_expires_at: string | null
  created_at: string
}

/** An invitation (a side named by an e-mail fingerprint) is open this long; the initiator can renew it. */
export const INVITATION_OPEN_SECONDS = 30 * 24 * 3600
/** A closed invitation stays (refusing with invitation_expired) this long, then is removed and recorded as closed. */
export const CLOSED_INVITATION_KEEP_SECONDS = 365 * 24 * 3600
/** A closed handshake id is refused for registration this long. */
export const CLOSED_HANDSHAKE_KEEP_SECONDS = 730 * 24 * 3600

export type ClosedReason = 'revoked' | 'invitation_expired'

/**
 * The value the relay keeps for a closed handshake id: SHA-256 of the id under a fixed label, not
 * the id itself. Handshake ids carry a random UUID (122 random bits), so the value cannot be
 * turned back into an id, and no key is needed (nothing to rotate). The PostgreSQL function
 * relay.closed_key computes the same value.
 */
export function closedHandshakeKey(handshakeId: string): string {
  return createHash('sha256').update(`wrdesk-relay/handshake-closed/v1:${handshakeId}`, 'utf8').digest('hex')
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

export type RegisterRefusal =
  | 'issuer_mismatch'
  | 'email_not_verified'
  | 'email_route_mismatch'
  | 'handshake_not_party'
  | 'invitation_expired'
  | 'handshake_closed'

export type RegisterHandshakeResult =
  | {
      ok: true
      /** Body fields that were not applied (the other side's values, or a renewal that does not apply). */
      ignored: string[]
      invitationExpiresAt: string | null
      /** The sides as stored after the registration. */
      initiatorUserId: string
      acceptorUserId: string
    }
  | { ok: false; reason: RegisterRefusal; closedReason?: ClosedReason }

/** What a registration asks for (user ids already fingerprinted where they were addresses). */
export interface RegistrationInput {
  handshakeId: string
  initiatorUserId: string
  acceptorUserId: string
  initiatorDeviceId?: string
  acceptorDeviceId?: string
  initiatorDeviceRole?: string
  acceptorDeviceRole?: string
  initiatorDeviceName?: string
  acceptorDeviceName?: string
  renewInvitation?: boolean
}

export type HandshakeRow = Omit<HandshakeEntry, 'created_at'>

export type RegistrationDecision =
  | { ok: true; row: HandshakeRow; ignored: string[]; create: boolean }
  | { ok: false; reason: Exclude<RegisterRefusal, 'handshake_closed'> }

type Side = 'initiator' | 'acceptor'
const SIDES: readonly Side[] = ['initiator', 'acceptor']
const DEVICE_FIELDS = ['device_id', 'device_role', 'device_name'] as const
type DeviceField = (typeof DEVICE_FIELDS)[number]

function incomingDeviceField(input: RegistrationInput, side: Side, f: DeviceField): string | undefined {
  const map: Record<Side, Record<DeviceField, string | undefined>> = {
    initiator: { device_id: input.initiatorDeviceId, device_role: input.initiatorDeviceRole, device_name: input.initiatorDeviceName },
    acceptor: { device_id: input.acceptorDeviceId, device_role: input.acceptorDeviceRole, device_name: input.acceptorDeviceName },
  }
  const v = map[side][f]
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function hasInvitedSide(row: Pick<HandshakeEntry, 'initiator_user_id' | 'acceptor_user_id'>): boolean {
  return isEmailRoute(row.initiator_user_id) || isEmailRoute(row.acceptor_user_id)
}

/** The row has an invited side whose invitation has closed. */
export function invitationClosed(row: HandshakeEntry | null, nowMs: number = Date.now()): boolean {
  if (!row || !row.invitation_expires_at || !hasInvitedSide(row)) return false
  return Date.parse(row.invitation_expires_at) <= nowMs
}

/**
 * The registration rule, one row at a time (see the header). Pure: the store reads the row, calls
 * this and writes the result in one transaction. PostgreSQL applies the same rule in
 * relay.register_handshake.
 */
export function decideRegistration(
  existing: HandshakeEntry | null,
  input: RegistrationInput,
  caller: CallerIdentity | undefined,
  nowMs: number,
): RegistrationDecision {
  const sub = caller?.sub?.trim() || null
  const iss = caller?.iss?.trim() || null
  const ignored: string[] = []
  const openUntil = new Date(nowMs + INVITATION_OPEN_SECONDS * 1000).toISOString()

  if (!existing) {
    const { initiatorIss, acceptorIss } = issuersForRegistration(input.initiatorUserId, input.acceptorUserId, caller)
    if (input.renewInvitation) ignored.push('renew_invitation')
    const row: HandshakeRow = {
      handshake_id: input.handshakeId,
      initiator_user_id: input.initiatorUserId,
      acceptor_user_id: input.acceptorUserId,
      initiator_device_id: incomingDeviceField(input, 'initiator', 'device_id') ?? null,
      acceptor_device_id: incomingDeviceField(input, 'acceptor', 'device_id') ?? null,
      initiator_device_role: incomingDeviceField(input, 'initiator', 'device_role') ?? null,
      acceptor_device_role: incomingDeviceField(input, 'acceptor', 'device_role') ?? null,
      initiator_device_name: incomingDeviceField(input, 'initiator', 'device_name') ?? null,
      acceptor_device_name: incomingDeviceField(input, 'acceptor', 'device_name') ?? null,
      initiator_iss: initiatorIss,
      acceptor_iss: acceptorIss,
      invitation_expires_at: hasInvitedSide({ initiator_user_id: input.initiatorUserId, acceptor_user_id: input.acceptorUserId })
        ? openUntil
        : null,
    }
    return { ok: true, row, ignored, create: true }
  }

  if (issuerConflict(existing, caller)) return { ok: false, reason: 'issuer_mismatch' }

  const { created_at: _created, ...current } = existing
  const row: HandshakeRow = { ...current }
  const userOf = (s: Side) => (s === 'initiator' ? row.initiator_user_id : row.acceptor_user_id)
  const incomingUser = (s: Side) => (s === 'initiator' ? input.initiatorUserId : input.acceptorUserId)
  const own = new Set<Side>(SIDES.filter((s) => sub !== null && userOf(s) === sub))
  let tookOver: Side | null = null

  if (own.size === 0) {
    // Not a party: the only change allowed is taking an invited side with the matching verified address.
    const side = SIDES.find((s) => isEmailRoute(userOf(s)) && sub !== null && incomingUser(s) === sub)
    if (!side) return { ok: false, reason: 'handshake_not_party' }
    if (invitationClosed(existing, nowMs)) return { ok: false, reason: 'invitation_expired' }
    if (!caller?.emailVerified) return { ok: false, reason: 'email_not_verified' }
    if (!caller.emailRoutes?.includes(userOf(side))) return { ok: false, reason: 'email_route_mismatch' }
    if (side === 'initiator') {
      row.initiator_user_id = sub!
      row.initiator_iss = iss
    } else {
      row.acceptor_user_id = sub!
      row.acceptor_iss = iss
    }
    if (!hasInvitedSide(row)) row.invitation_expires_at = null
    own.add(side)
    tookOver = side
  }

  for (const s of SIDES) {
    const r = row as unknown as Record<string, string | null>
    // A party changes its own side, and only where the body names it there.
    if (own.has(s) && incomingUser(s) === sub) {
      if (!r[`${s}_iss`] && iss) r[`${s}_iss`] = iss
      for (const f of DEVICE_FIELDS) {
        const v = incomingDeviceField(input, s, f)
        if (v !== undefined) r[`${s}_${f}`] = v
      }
      continue
    }
    if (incomingUser(s) !== r[`${s}_user_id`]) ignored.push(`${s}_user_id`)
    for (const f of DEVICE_FIELDS) {
      const v = incomingDeviceField(input, s, f)
      if (v !== undefined && v !== r[`${s}_${f}`]) ignored.push(`${s}_${f}`)
    }
  }

  if (input.renewInvitation) {
    // Only the initiator renews, and only while the acceptor side is still an invitation (open or closed).
    if (tookOver === null && own.has('initiator') && input.initiatorUserId === sub && isEmailRoute(row.acceptor_user_id)) {
      row.invitation_expires_at = openUntil
    } else {
      ignored.push('renew_invitation')
    }
  }

  return { ok: true, row, ignored, create: false }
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
    /** The initiator renews the invitation of the acceptor side (INVITATION_OPEN_SECONDS from now). */
    renewInvitation?: boolean,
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
      renewInvitation?: boolean,
    ): RegisterHandshakeResult {
      const db = store.getDb()
      void initiatorEmail
      void acceptorEmail
      const read = (id: string) => this.getHandshake(id)
      // Read, decide and write in one transaction: registrations of one row cannot interleave.
      const tx = db.transaction((): RegisterHandshakeResult => {
        const existing = read(handshakeId)
        if (!existing) {
          const closed = db
            .prepare(`SELECT reason FROM coordination_handshake_closed WHERE id_hash = ?`)
            .get(closedHandshakeKey(handshakeId)) as { reason: ClosedReason } | undefined
          if (closed) return { ok: false, reason: 'handshake_closed', closedReason: closed.reason }
        }
        const d = decideRegistration(
          existing,
          {
            handshakeId,
            initiatorUserId,
            acceptorUserId,
            initiatorDeviceId,
            acceptorDeviceId,
            initiatorDeviceRole,
            acceptorDeviceRole,
            initiatorDeviceName,
            acceptorDeviceName,
            renewInvitation,
          },
          callerIdentity,
          Date.now(),
        )
        if (!d.ok) return d
        const r = d.row
        db.prepare(
          `INSERT INTO coordination_handshake_registry (
             handshake_id, initiator_user_id, acceptor_user_id,
             initiator_device_id, acceptor_device_id,
             initiator_device_role, acceptor_device_role,
             initiator_device_name, acceptor_device_name,
             initiator_iss, acceptor_iss, invitation_expires_at,
             created_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(handshake_id) DO UPDATE SET
             initiator_user_id = excluded.initiator_user_id,
             acceptor_user_id = excluded.acceptor_user_id,
             initiator_device_id = excluded.initiator_device_id,
             acceptor_device_id = excluded.acceptor_device_id,
             initiator_device_role = excluded.initiator_device_role,
             acceptor_device_role = excluded.acceptor_device_role,
             initiator_device_name = excluded.initiator_device_name,
             acceptor_device_name = excluded.acceptor_device_name,
             initiator_iss = excluded.initiator_iss,
             acceptor_iss = excluded.acceptor_iss,
             invitation_expires_at = excluded.invitation_expires_at`,
        ).run(
          r.handshake_id,
          r.initiator_user_id,
          r.acceptor_user_id,
          r.initiator_device_id,
          r.acceptor_device_id,
          r.initiator_device_role,
          r.acceptor_device_role,
          r.initiator_device_name,
          r.acceptor_device_name,
          r.initiator_iss,
          r.acceptor_iss,
          r.invitation_expires_at,
          new Date().toISOString(),
        )
        return {
          ok: true,
          ignored: d.ignored,
          invitationExpiresAt: r.invitation_expires_at,
          initiatorUserId: r.initiator_user_id,
          acceptorUserId: r.acceptor_user_id,
        }
      })
      return tx()
    },

    getHandshake(handshakeId: string): HandshakeEntry | null {
      const db = store.getDb()
      const row = db.prepare(
        `SELECT handshake_id, initiator_user_id, acceptor_user_id,
                
                initiator_device_id, acceptor_device_id,
                initiator_device_role, acceptor_device_role,
                initiator_device_name, acceptor_device_name,
                initiator_iss, acceptor_iss, invitation_expires_at,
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

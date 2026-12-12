/**
 * Coordination Service — the relay's storage, as one asynchronous interface.
 *
 * Every operation that must be atomic is one method here, made atomic by the store (a PostgreSQL
 * transaction or function). Callers never compose a check and a write out of two calls. PostgreSQL
 * is the only store (decision D1).
 */

import type { HandshakeEntry, RegisterHandshakeResult, CallerIdentity, ClosedReason } from './handshakeRegistry.js'
import type { PairingCodeEntry, RegisterResult } from './pairingCodeRegistry.js'

export type RelayStoreKind = 'postgres'

export interface PendingCapsule {
  id: string
  capsule_json: string
}

export interface CapsuleRelayRoute {
  handshakeId: string
  senderUserId: string
  senderDeviceId: string | null
  recipientUserId: string
}

export interface StoreCapsuleInput {
  id: string
  handshakeId: string
  senderUserId: string
  recipientUserId: string
  recipientDeviceId: string | null
  capsuleJson: string
  retentionDays: number
  /**
   * When set, the capsule is stored only while the recipient has fewer unacknowledged capsules
   * than this (checked in the same transaction as the insert).
   */
  maxPendingForRecipient?: number
  /**
   * When set, the sender's monthly quota is consumed in the same transaction as the insert; the
   * capsule is not stored when the quota is used up.
   */
  monthlyQuota?: MonthlyQuota
  /**
   * A revoke from a party: when the capsule is stored, the handshake row and its health reports are
   * removed and the id is recorded as closed, in the same transaction. Not stored: nothing changes.
   */
  closeHandshake?: 'revoked'
}

export interface MonthlyQuota {
  userId: string
  /** Calendar month of the relay's clock, YYYY-MM. */
  monthKey: string
  limit: number
}

export type StoreCapsuleResult =
  | { stored: true }
  | { stored: false; reason: 'recipient_full' | 'monthly_quota' }

export interface HandshakeRegistration {
  handshakeId: string
  initiatorUserId: string
  acceptorUserId: string
  initiatorDeviceId?: string
  acceptorDeviceId?: string
  initiatorDeviceRole?: string
  acceptorDeviceRole?: string
  initiatorDeviceName?: string
  acceptorDeviceName?: string
  /** The initiator renews the invitation of the acceptor side. */
  renewInvitation?: boolean
}

export interface HandshakeHealthReport {
  handshake_id: string
  reporter_device_id: string
  reporter_user_id: string
  health_tier: string
  reason: string | null
  endpoint_kind: string | null
  updated_at: string
}

/** Database state for /health (B6). Read live; never changes the status code by itself (F4). */
export interface DatabaseHealth {
  reachable: boolean
  /** Role of the node the relay is connected to. */
  role: 'primary' | 'replica' | null
  schema_version: number | null
  schema_expected: number
  /** The connection to the database is TLS. */
  tls: boolean | null
  replication: { configured: boolean; connected_replicas: number | null }
  archive: { configured: boolean; last_archived_age_seconds: number | null; failed_count: number | null }
  backup: { configured: boolean; last_backup_age_seconds: number | null; note?: string }
}

export interface RelayStore {
  readonly kind: RelayStoreKind
  init(): Promise<void>
  close(): Promise<void>
  /** The store answers a trivial query. */
  checkHealth(): Promise<boolean>
  /** The data volume is encrypted at rest, as reported by the provisioning tool (relay.ops_status). */
  storageEncrypted(): Promise<boolean>

  // ── capsules ──────────────────────────────────────────────────────────────
  storeCapsule(input: StoreCapsuleInput): Promise<StoreCapsuleResult>
  /** Unacknowledged, unexpired capsules for a recipient (and device), oldest first. */
  getPendingCapsules(userId: string, emailRoutes: readonly string[], deviceId?: string | null): Promise<PendingCapsule[]>
  markPushed(id: string): Promise<void>
  /** The route of a stored capsule, or of the stub an acknowledged capsule leaves until its ingest ack is forwarded. */
  getCapsuleRelayRoute(id: string): Promise<CapsuleRelayRoute | null>
  /**
   * Acknowledge capsules addressed to this recipient (account id or one of its e-mail routes);
   * returns how many matched. The capsule and its content are deleted at once; if its ingest ack was
   * not forwarded yet, a stub with the forwarding fields stays (removed by markIngestAckForwarded or
   * cleanupAcknowledged, at the latest one hour after the ACK).
   */
  acknowledgeCapsules(ids: string[], userId: string, emailRoutes: readonly string[]): Promise<number>
  /** The receiver's beap_ingest_ack for this capsule was forwarded to the sender: drop its stub, if any. */
  markIngestAckForwarded(id: string): Promise<void>
  countPending(): Promise<number>
  countPendingForRecipient(recipientUserId: string): Promise<number>
  getPendingDeviceAggregateForUser(userId: string): Promise<Array<{ recipient_device_id: string | null; count: number }>>
  cleanupExpired(): Promise<number>
  /** Remove stubs of acknowledged capsules one hour after the ACK. */
  cleanupAcknowledged(): Promise<number>
  /**
   * Remove invitations that have been closed for CLOSED_INVITATION_KEEP_SECONDS (a side still an
   * e-mail fingerprint); each id is recorded as closed ('invitation_expired').
   */
  cleanupClosedInvitations(): Promise<number>
  /** Other retention rules of the store (quota months, removal log, orphaned health reports, closed ids). */
  cleanupRetention(): Promise<number>

  // ── monthly quota (decision F5: kept in the store, survives a restart) ────
  /** Capsules and signals counted against this sender in this month. */
  getMonthlyUsage(userId: string, monthKey: string): Promise<number>
  /** Count one against the quota if it is below the limit; false when it is used up. */
  consumeMonthlyQuota(userId: string, monthKey: string, limit: number): Promise<boolean>

  // ── handshake registry ────────────────────────────────────────────────────
  registerHandshake(reg: HandshakeRegistration, caller: CallerIdentity): Promise<RegisterHandshakeResult>
  getHandshake(handshakeId: string): Promise<HandshakeEntry | null>
  /** Why a handshake id is closed (revoked, or a removed closed invitation), or null. */
  getHandshakeClosure(handshakeId: string): Promise<{ reason: ClosedReason } | null>

  // ── handshake health reports ──────────────────────────────────────────────
  upsertHandshakeHealthReport(
    handshakeId: string,
    reporterDeviceId: string,
    reporterUserId: string,
    healthTier: string,
    reason: string | null,
    endpointKind: string | null,
  ): Promise<void>
  getHandshakeHealthReport(handshakeId: string, reporterDeviceId: string): Promise<HandshakeHealthReport | null>

  // ── pairing codes ─────────────────────────────────────────────────────────
  registerPairingCode(userId: string, instanceId: string, pairingCode: string, deviceName: string): Promise<RegisterResult>
  resolvePairingCode(userId: string, pairingCode: string): Promise<PairingCodeEntry | null>

  /** PostgreSQL: the database state reported by /health. */
  describeDatabase?(): Promise<DatabaseHealth>
}

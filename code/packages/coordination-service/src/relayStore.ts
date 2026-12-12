/**
 * Coordination Service — the relay's storage, as one asynchronous interface.
 *
 * Every operation that must be atomic is one method here, so each store implementation makes
 * it atomic in its own way (a SQLite transaction, a PostgreSQL transaction or function). Callers
 * never compose a check and a write out of two calls.
 */

import type { ValidatedIdentity } from './auth.js'
import type { HandshakeEntry, RegisterHandshakeResult, CallerIdentity } from './handshakeRegistry.js'
import type { PairingCodeEntry, RegisterResult } from './pairingCodeRegistry.js'

export type RelayStoreKind = 'sqlite' | 'postgres'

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
  initiatorEmail?: string
  acceptorEmail?: string
  initiatorDeviceId?: string
  acceptorDeviceId?: string
  initiatorDeviceRole?: string
  acceptorDeviceRole?: string
  initiatorDeviceName?: string
  acceptorDeviceName?: string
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
  /** The data is encrypted at rest (SQLite: the open file is SQLCipher). */
  storageEncrypted(): Promise<boolean>

  // ── capsules ──────────────────────────────────────────────────────────────
  storeCapsule(input: StoreCapsuleInput): Promise<StoreCapsuleResult>
  /** Unacknowledged, unexpired capsules for a recipient (and device), oldest first. */
  getPendingCapsules(userId: string, email?: string | null, deviceId?: string | null): Promise<PendingCapsule[]>
  markPushed(id: string): Promise<void>
  getCapsuleRelayRoute(id: string): Promise<CapsuleRelayRoute | null>
  /** Acknowledge capsules addressed to this recipient; returns how many matched. */
  acknowledgeCapsules(ids: string[], userId: string, email?: string | null): Promise<number>
  countPending(): Promise<number>
  countPendingForRecipient(recipientUserId: string): Promise<number>
  getPendingDeviceAggregateForUser(userId: string): Promise<Array<{ recipient_device_id: string | null; count: number }>>
  cleanupExpired(): Promise<number>
  cleanupAcknowledged(): Promise<number>
  cleanupStaleHandshakes(ttlSeconds: number): Promise<number>

  // ── monthly quota (decision F5: kept in the store, survives a restart) ────
  /** Capsules and signals counted against this sender in this month. */
  getMonthlyUsage(userId: string, monthKey: string): Promise<number>
  /** Count one against the quota if it is below the limit; false when it is used up. */
  consumeMonthlyQuota(userId: string, monthKey: string, limit: number): Promise<boolean>

  // ── handshake registry ────────────────────────────────────────────────────
  registerHandshake(reg: HandshakeRegistration, caller: CallerIdentity): Promise<RegisterHandshakeResult>
  getHandshake(handshakeId: string): Promise<HandshakeEntry | null>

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

  // ── token cache ───────────────────────────────────────────────────────────
  /** A cached identity for this token hash that has not expired, or null. */
  getCachedIdentity(tokenHash: string): Promise<Omit<ValidatedIdentity, 'iss'> | null>
  cacheIdentity(tokenHash: string, identity: ValidatedIdentity, ttlMs: number): Promise<void>

  /** PostgreSQL: the database state reported by /health. */
  describeDatabase?(): Promise<DatabaseHealth>
}

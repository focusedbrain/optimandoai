/**
 * Coordination Service — RelayStore on PostgreSQL.
 *
 * The relay connects as relay_app: it reads tables and changes data only through the functions
 * of schema relay (migrations/0001_relay_schema.sql), which make each check-and-write atomic in
 * the database. Every statement is one round trip in autocommit; no transaction is held open
 * across an await of the relay.
 *
 * Connection loss and failover: a statement that is safe to repeat (a read, or a write whose
 * repetition changes nothing) is retried a bounded number of times with backoff. Any other
 * statement fails at once with a clear error, which the routes answer with 503.
 */

import pg from 'pg'
import type { PoolClient } from 'pg'
import type { CallerIdentity, ClosedReason, HandshakeEntry, RegisterHandshakeResult } from './handshakeRegistry.js'
import { issuersForRegistration } from './handshakeRegistry.js'
import {
  pairingLookupInputOk,
  pairingRegistrationInputOk,
  type PairingCodeEntry,
  type RegisterResult,
} from './pairingCodeRegistry.js'
import type {
  CapsuleRelayRoute,
  DatabaseHealth,
  HandshakeHealthReport,
  HandshakeRegistration,
  PendingCapsule,
  RelayStore,
  StoreCapsuleInput,
  StoreCapsuleResult,
} from './relayStore.js'
import { describePgTarget, pgClientOptions, type PgConnectionConfig } from './pgConfig.js'
import { expectedSchemaVersion, loadMigrations, verifyRelaySchema, type MigrationFile } from './pgMigrations.js'

export interface PostgresStoreOptions {
  /** Replicas the cluster is configured with (inventory); 0 = no replica expected. */
  replicasExpected?: number
  /** A backup repository is configured (inventory). */
  backupRepositoryConfigured?: boolean
  /** Migrations this build is written for (default: the bundled migrations/ directory). */
  migrations?: MigrationFile[]
  log?: (line: string) => void
}

export interface PostgresRelayStore extends RelayStore {
  readonly kind: 'postgres'
  describeDatabase(): Promise<DatabaseHealth>
}

export class RelayStoreUnavailableError extends Error {
  /**
   * `retryable`: the database may come back by itself (not reachable, still starting, a replica
   * not yet promoted, the connection lost). A wrong configuration (superuser role, TLS not as
   * configured, schema) is not retryable.
   */
  constructor(
    message: string,
    readonly cause?: unknown,
    readonly retryable = false,
  ) {
    super(message)
    this.name = 'RelayStoreUnavailableError'
  }
}

/** Error classes after which a statement that is safe to repeat is tried again. */
const TRANSIENT_SQLSTATES = new Set([
  '08000', '08001', '08003', '08004', '08006', '08007', // connection exception
  '57P01', '57P02', '57P03', // admin/crash shutdown, cannot connect now
  '25006', // read-only transaction: connected to a replica during a failover
  '53300', // too many connections
  '40001', '40P01', // serialization failure, deadlock
])
const TRANSIENT_NODE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'])

export function isTransientDatabaseError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null
  if (!e) return false
  if (typeof e.code === 'string' && (TRANSIENT_SQLSTATES.has(e.code) || TRANSIENT_NODE_CODES.has(e.code))) return true
  const msg = typeof e.message === 'string' ? e.message : ''
  return /Connection terminated|connection timeout|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(msg)
}

const RETRY_DELAYS_MS = [100, 400, 1_200]
const ISO = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

const HANDSHAKE_COLUMNS = `handshake_id, initiator_user_id, acceptor_user_id,
  initiator_device_id, acceptor_device_id,
  initiator_device_role, acceptor_device_role, initiator_device_name, acceptor_device_name,
  initiator_iss, acceptor_iss, ${ISO('invitation_expires_at')} AS invitation_expires_at, ${ISO('created_at')} AS created_at`

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function createPostgresRelayStore(cfg: PgConnectionConfig, opts: PostgresStoreOptions = {}): PostgresRelayStore {
  const log = opts.log ?? ((line: string) => console.log(line))
  const migrations = opts.migrations ?? loadMigrations()
  const expected = expectedSchemaVersion(migrations)
  let pool: pg.Pool | null = null

  function ensurePool(): pg.Pool {
    if (!pool) throw new RelayStoreUnavailableError('Storage unavailable')
    return pool
  }

  /**
   * One statement. `repeatable` marks a statement that may be sent again after a connection
   * loss without changing the outcome.
   */
  async function q<R extends pg.QueryResultRow = any>(
    sql: string,
    params: unknown[],
    repeatable: boolean,
  ): Promise<pg.QueryResult<R>> {
    const attempts = repeatable ? RETRY_DELAYS_MS.length + 1 : 1
    let lastErr: unknown
    for (let i = 0; i < attempts; i++) {
      try {
        return await ensurePool().query<R>(sql, params)
      } catch (err) {
        lastErr = err
        if (!isTransientDatabaseError(err) || i === attempts - 1) break
        await sleep(RETRY_DELAYS_MS[i])
      }
    }
    if (isTransientDatabaseError(lastErr)) {
      throw new RelayStoreUnavailableError(`Storage unavailable: ${(lastErr as Error)?.message ?? 'database error'}`, lastErr, true)
    }
    throw lastErr
  }

  const store: PostgresRelayStore = {
    kind: 'postgres',

    /**
     * Start only when the database is reachable, the relay is connected as a role that is not a
     * superuser, the connection's TLS is as configured, the node is the primary, and the schema
     * fits this build (B5). Otherwise throw with a clear message; the relay does not start.
     */
    async init(): Promise<void> {
      if (pool) return
      const p = new pg.Pool(pgClientOptions(cfg, 'beap-relay'))
      // An idle client losing its connection must not crash the process.
      p.on('error', (err) => log(`[Coordination] database connection lost: ${err.message}`))
      let client: PoolClient | undefined
      try {
        try {
          client = await p.connect()
        } catch (err: any) {
          throw new RelayStoreUnavailableError(
            `the relay database is not reachable (${describePgTarget(cfg)}): ${err?.message ?? 'error'}`,
            err,
            true,
          )
        }
        // A checked-out client has no pool listener: its connection failing must not crash the
        // process (the query in flight fails and is handled below).
        client.on('error', (err) => log(`[Coordination] database connection lost during start: ${err.message}`))
        const who = await client.query(
          `SELECT current_user AS name,
                  (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
                  pg_is_in_recovery() AS replica,
                  COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS tls`,
        )
        const row = who.rows[0]
        if (row.superuser) {
          throw new RelayStoreUnavailableError(`the relay must not connect as a superuser (connected as ${row.name})`)
        }
        if (cfg.sslmode === 'verify-full' && !row.tls) {
          throw new RelayStoreUnavailableError('the database connection is not TLS although sslmode is verify-full')
        }
        if (row.replica) {
          // A single node comes up as a replica and is promoted moments later: try again.
          throw new RelayStoreUnavailableError(`the database node at ${cfg.host}:${cfg.port} is a replica, not the primary`, undefined, true)
        }
        const version = await verifyRelaySchema(client, migrations)
        log(`[Coordination] database ${describePgTarget(cfg)}: schema ${version} (this build: ${expected})`)
      } catch (err) {
        client?.release()
        client = undefined
        await p.end().catch(() => undefined)
        if (!(err instanceof RelayStoreUnavailableError) && isTransientDatabaseError(err)) {
          throw new RelayStoreUnavailableError(
            `the relay database connection failed during start (${describePgTarget(cfg)}): ${(err as Error)?.message ?? 'error'}`,
            err,
            true,
          )
        }
        throw err
      }
      client.release()
      pool = p
    },

    async close(): Promise<void> {
      const p = pool
      pool = null
      if (p) await p.end()
    },

    /** Can serve: the database answers and the node is the primary. */
    async checkHealth(): Promise<boolean> {
      if (!pool) return false
      try {
        const r = await pool.query(`SELECT NOT pg_is_in_recovery() AS primary`)
        return r.rows[0]?.primary === true
      } catch {
        return false
      }
    },

    /** The database's data volume is encrypted, as verified and recorded by the provisioning tool. */
    async storageEncrypted(): Promise<boolean> {
      if (!pool) return false
      try {
        const r = await pool.query(`SELECT data_volume_encrypted FROM relay.ops_status WHERE singleton`)
        return r.rows[0]?.data_volume_encrypted === true
      } catch {
        return false
      }
    },

    // ── capsules ──────────────────────────────────────────────────────────────────────────
    async storeCapsule(c: StoreCapsuleInput): Promise<StoreCapsuleResult> {
      const r = await q<{ outcome: string }>(
        `SELECT relay.store_capsule($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) AS outcome`,
        [
          c.id,
          c.handshakeId,
          c.senderUserId,
          c.recipientUserId,
          c.recipientDeviceId ?? null,
          c.capsuleJson,
          c.retentionDays,
          c.maxPendingForRecipient ?? null,
          c.monthlyQuota?.userId ?? null,
          c.monthlyQuota?.monthKey ?? null,
          c.monthlyQuota?.limit ?? null,
          c.closeHandshake ?? null,
        ],
        false,
      )
      const outcome = r.rows[0]?.outcome
      if (outcome === 'stored') return { stored: true }
      if (outcome === 'recipient_full' || outcome === 'monthly_quota') return { stored: false, reason: outcome }
      throw new Error(`relay.store_capsule returned an unknown outcome: ${String(outcome)}`)
    },

    async getPendingCapsules(userId: string, emailRoutes: readonly string[], deviceId?: string | null): Promise<PendingCapsule[]> {
      const recipients = [userId, ...emailRoutes]
      const dev = typeof deviceId === 'string' && deviceId.trim().length > 0 ? deviceId.trim() : null
      const r = await q<PendingCapsule>(
        `SELECT c.id, c.capsule_json
           FROM relay.capsule c
          WHERE c.recipient_user_id = ANY ($1::text[])
            AND ($2::text IS NULL OR c.recipient_device_id = $2 OR c.recipient_device_id IS NULL)
            AND c.expires_at > now()
          ORDER BY c.seq`,
        [recipients, dev],
        true,
      )
      return r.rows
    },

    async markPushed(id: string): Promise<void> {
      await q(`SELECT relay.mark_pushed($1)`, [id], true)
    },

    async getCapsuleRelayRoute(id: string): Promise<CapsuleRelayRoute | null> {
      // A stored capsule, or the stub an acknowledged capsule leaves until its ingest ack is forwarded.
      const r = await q<{ handshake_id: string; sender_user_id: string; sender_device_id: string | null; recipient_user_id: string }>(
        `SELECT handshake_id, sender_user_id, relay.capsule_sender_device_id(capsule_json) AS sender_device_id,
                recipient_user_id
           FROM relay.capsule WHERE id = $1
         UNION ALL
         SELECT handshake_id, sender_user_id, sender_device_id, recipient_user_id
           FROM relay.ingest_ack_route WHERE capsule_id = $1
         LIMIT 1`,
        [id],
        true,
      )
      const row = r.rows[0]
      if (!row) return null
      return {
        handshakeId: row.handshake_id,
        senderUserId: row.sender_user_id,
        senderDeviceId: row.sender_device_id,
        recipientUserId: row.recipient_user_id,
      }
    },

    async markIngestAckForwarded(id: string): Promise<void> {
      await q(`SELECT relay.mark_ingest_ack_forwarded($1)`, [id], true)
    },

    async acknowledgeCapsules(ids: string[], userId: string, emailRoutes: readonly string[]): Promise<number> {
      if (ids.length === 0) return 0
      const recipients = [userId, ...emailRoutes]
      const r = await q<{ id: string }>(`SELECT relay.acknowledge_capsules($1::text[], $2::text[]) AS id`, [ids, recipients], true)
      const matched = new Set(r.rows.map((x) => x.id))
      const acknowledged = ids.filter((id) => matched.has(id)).length
      const unauthorized = ids.length - acknowledged
      if (unauthorized > 0) {
        console.warn('[Coordination] ACK_UNAUTHORIZED', { user_id: userId, capsule_count: ids.length, unauthorized })
      }
      return acknowledged
    },

    async countPending(): Promise<number> {
      const r = await q<{ n: string }>(
        `SELECT count(*) AS n FROM relay.capsule c WHERE c.expires_at > now()`,
        [],
        true,
      )
      return Number(r.rows[0]?.n ?? 0)
    },

    async countPendingForRecipient(recipientUserId: string): Promise<number> {
      const r = await q<{ n: string }>(
        `SELECT count(*) AS n FROM relay.capsule c
          WHERE c.recipient_user_id = $1 AND c.expires_at > now()`,
        [recipientUserId],
        true,
      )
      return Number(r.rows[0]?.n ?? 0)
    },

    async getPendingDeviceAggregateForUser(userId: string) {
      const r = await q<{ recipient_device_id: string | null; count: string }>(
        `SELECT c.recipient_device_id, count(*) AS count
           FROM relay.capsule c
          WHERE c.recipient_user_id = $1 AND c.expires_at > now()
          GROUP BY c.recipient_device_id`,
        [userId],
        true,
      )
      return r.rows.map((x) => ({ recipient_device_id: x.recipient_device_id, count: Number(x.count) }))
    },

    async cleanupExpired(): Promise<number> {
      const r = await q<{ n: number }>(`SELECT relay.remove_expired_capsules() AS n`, [], true)
      return Number(r.rows[0]?.n ?? 0)
    },

    async cleanupAcknowledged(): Promise<number> {
      const r = await q<{ n: number }>(`SELECT relay.remove_ingest_ack_routes() AS n`, [], true)
      return Number(r.rows[0]?.n ?? 0)
    },

    async cleanupClosedInvitations(): Promise<number> {
      const r = await q<{ n: number }>(`SELECT relay.remove_closed_invitations() AS n`, [], true)
      return Number(r.rows[0]?.n ?? 0)
    },

    async cleanupRetention(): Promise<number> {
      let n = 0
      for (const fn of ['remove_past_quota_months', 'remove_orphaned_health_reports', 'remove_old_closed_handshakes', 'remove_old_removal_log']) {
        const r = await q<{ n: number }>(`SELECT relay.${fn}() AS n`, [], true)
        n += Number(r.rows[0]?.n ?? 0)
      }
      return n
    },

    // ── monthly quota ─────────────────────────────────────────────────────────────────────
    async getMonthlyUsage(userId: string, monthKey: string): Promise<number> {
      const r = await q<{ used: number }>(
        `SELECT used FROM relay.monthly_quota WHERE user_id = $1 AND month_key = $2`,
        [userId, monthKey],
        true,
      )
      return Number(r.rows[0]?.used ?? 0)
    },

    async consumeMonthlyQuota(userId: string, monthKey: string, limit: number): Promise<boolean> {
      const r = await q<{ ok: boolean }>(`SELECT relay.consume_monthly_quota($1, $2, $3) AS ok`, [userId, monthKey, limit], false)
      return r.rows[0]?.ok === true
    },

    // ── handshake registry ────────────────────────────────────────────────────────────────
    async registerHandshake(reg: HandshakeRegistration, caller: CallerIdentity): Promise<RegisterHandshakeResult> {
      const { initiatorIss, acceptorIss } = issuersForRegistration(reg.initiatorUserId, reg.acceptorUserId, caller)
      const r = await q<{
        o_outcome: string
        o_ignored: string[] | null
        o_invitation_expires_at: string | null
        o_initiator_user_id: string | null
        o_acceptor_user_id: string | null
        o_closed_reason: string | null
      }>(
        `SELECT o_outcome, o_ignored, ${ISO('o_invitation_expires_at')} AS o_invitation_expires_at,
                o_initiator_user_id, o_acceptor_user_id, o_closed_reason
           FROM relay.register_handshake($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::text[], $15, $16)`,
        [
          reg.handshakeId,
          reg.initiatorUserId,
          reg.acceptorUserId,
          reg.initiatorDeviceId ?? null,
          reg.acceptorDeviceId ?? null,
          reg.initiatorDeviceRole ?? null,
          reg.acceptorDeviceRole ?? null,
          reg.initiatorDeviceName ?? null,
          reg.acceptorDeviceName ?? null,
          initiatorIss,
          acceptorIss,
          caller?.sub?.trim() || null,
          caller?.iss?.trim() || null,
          [...(caller?.emailRoutes ?? [])],
          caller?.emailVerified === true,
          reg.renewInvitation === true,
        ],
        // The same registration sent twice leaves the same row (a renewal moves the end of the
        // invitation to "now + 30 days" again): safe to repeat.
        true,
      )
      const row = r.rows[0]
      const outcome = row?.o_outcome
      if (outcome === 'ok') {
        return {
          ok: true,
          ignored: row!.o_ignored ?? [],
          invitationExpiresAt: row!.o_invitation_expires_at,
          initiatorUserId: row!.o_initiator_user_id!,
          acceptorUserId: row!.o_acceptor_user_id!,
        }
      }
      if (outcome === 'handshake_closed') {
        return { ok: false, reason: 'handshake_closed', closedReason: row!.o_closed_reason as ClosedReason }
      }
      if (
        outcome === 'issuer_mismatch' ||
        outcome === 'email_not_verified' ||
        outcome === 'email_route_mismatch' ||
        outcome === 'handshake_not_party' ||
        outcome === 'invitation_expired'
      ) {
        return { ok: false, reason: outcome }
      }
      throw new Error(`relay.register_handshake returned an unknown outcome: ${String(outcome)}`)
    },

    async getHandshakeClosure(handshakeId: string): Promise<{ reason: ClosedReason } | null> {
      const r = await q<{ reason: ClosedReason }>(
        `SELECT reason FROM relay.handshake_closed WHERE id_hash = relay.closed_key($1)`,
        [handshakeId],
        true,
      )
      return r.rows[0] ?? null
    },

    async getHandshake(handshakeId: string): Promise<HandshakeEntry | null> {
      const r = await q<HandshakeEntry>(`SELECT ${HANDSHAKE_COLUMNS} FROM relay.handshake WHERE handshake_id = $1`, [handshakeId], true)
      return r.rows[0] ?? null
    },

    // ── handshake health reports ──────────────────────────────────────────────────────────
    async upsertHandshakeHealthReport(handshakeId, reporterDeviceId, reporterUserId, healthTier, reason, endpointKind) {
      await q(
        `SELECT relay.upsert_health_report($1, $2, $3, $4, $5, $6)`,
        [handshakeId, reporterDeviceId, reporterUserId, healthTier, reason, endpointKind],
        true,
      )
    },

    async getHandshakeHealthReport(handshakeId: string, reporterDeviceId: string): Promise<HandshakeHealthReport | null> {
      const r = await q<HandshakeHealthReport>(
        `SELECT handshake_id, reporter_device_id, reporter_user_id, health_tier, reason, endpoint_kind,
                ${ISO('updated_at')} AS updated_at
           FROM relay.health_report WHERE handshake_id = $1 AND reporter_device_id = $2`,
        [handshakeId, reporterDeviceId],
        true,
      )
      return r.rows[0] ?? null
    },

    // ── pairing codes ─────────────────────────────────────────────────────────────────────
    async registerPairingCode(userId: string, instanceId: string, pairingCode: string, deviceName: string): Promise<RegisterResult> {
      if (!pairingRegistrationInputOk(userId, instanceId, pairingCode)) return { status: 'collision' }
      const r = await q<{ outcome: string }>(
        `SELECT relay.register_pairing_code($1, $2, $3, $4) AS outcome`,
        [userId, instanceId, pairingCode, deviceName],
        // A repeat after a lost answer would turn 'inserted' into 'idempotent': not repeated.
        false,
      )
      const outcome = r.rows[0]?.outcome
      if (outcome === 'inserted' || outcome === 'idempotent' || outcome === 'collision') return { status: outcome }
      throw new Error(`relay.register_pairing_code returned an unknown outcome: ${String(outcome)}`)
    },

    async resolvePairingCode(userId: string, pairingCode: string): Promise<PairingCodeEntry | null> {
      if (!pairingLookupInputOk(userId, pairingCode)) return null
      const r = await q<PairingCodeEntry>(
        `SELECT user_id, pairing_code, instance_id, device_name, ${ISO('created_at')} AS created_at
           FROM relay.pairing_code WHERE user_id = $1 AND pairing_code = $2`,
        [userId, pairingCode],
        true,
      )
      return r.rows[0] ?? null
    },


    // ── /health ───────────────────────────────────────────────────────────────────────────
    async describeDatabase(): Promise<DatabaseHealth> {
      const replicationConfigured = (opts.replicasExpected ?? 0) > 0
      const backupConfigured = opts.backupRepositoryConfigured === true
      const unreachable: DatabaseHealth = {
        reachable: false,
        role: null,
        schema_version: null,
        schema_expected: expected,
        tls: null,
        replication: { configured: replicationConfigured, connected_replicas: null },
        archive: { configured: false, last_archived_age_seconds: null, failed_count: null },
        backup: {
          configured: backupConfigured,
          last_backup_age_seconds: null,
          ...(backupConfigured ? {} : { note: 'no backup repository configured' }),
        },
      }
      if (!pool) return unreachable
      try {
        const r = await pool.query(
          `SELECT pg_is_in_recovery() AS replica,
                  COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS tls,
                  (SELECT max(version) FROM relay_meta.schema_migrations) AS schema_version,
                  (SELECT count(*) FROM pg_stat_replication) AS replicas,
                  current_setting('archive_mode') <> 'off' AS archive_on,
                  (SELECT extract(epoch FROM now() - last_archived_time) FROM pg_stat_archiver) AS archive_age,
                  (SELECT failed_count FROM pg_stat_archiver) AS archive_failed,
                  (SELECT backup_repository_configured FROM relay.ops_status WHERE singleton) AS backup_recorded_configured,
                  (SELECT extract(epoch FROM now() - last_backup_at) FROM relay.ops_status WHERE singleton) AS backup_age`,
        )
        const x = r.rows[0]
        const age = (v: unknown) => (v === null || v === undefined ? null : Math.max(0, Math.round(Number(v))))
        const backupKnown = backupConfigured || x.backup_recorded_configured === true
        return {
          reachable: true,
          role: x.replica ? 'replica' : 'primary',
          schema_version: x.schema_version === null ? null : Number(x.schema_version),
          schema_expected: expected,
          tls: x.tls === true,
          replication: { configured: replicationConfigured, connected_replicas: Number(x.replicas ?? 0) },
          archive: {
            configured: x.archive_on === true,
            last_archived_age_seconds: age(x.archive_age),
            failed_count: x.archive_failed === null || x.archive_failed === undefined ? null : Number(x.archive_failed),
          },
          backup: {
            configured: backupKnown,
            last_backup_age_seconds: age(x.backup_age),
            ...(backupKnown ? {} : { note: 'no backup repository configured' }),
          },
        }
      } catch {
        return unreachable
      }
    },
  }
  return store
}

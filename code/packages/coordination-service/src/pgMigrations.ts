/**
 * Coordination Service — PostgreSQL schema migrations.
 *
 * - Numbered, forward-only SQL files in migrations/ (NNNN_name.sql). Each runs in its own
 *   transaction, as the schema owner, under a session advisory lock, so two runners can never
 *   migrate at the same time. A file that was applied may never change (checksum).
 * - Migrations run as a step of their own (migration command), never as a side effect of starting
 *   the relay. The relay at start only checks that the schema fits it (verifyRelaySchema).
 * - Compatibility with the previous relay image (S6.5): a migration adds first and removes one
 *   release later, and takes no lock for more than a moment (lock_timeout). A migration that cannot
 *   meet that declares it in its header and is refused unless the command was started with the
 *   explicit flag:
 *       -- @blocking: <why it blocks the relay>
 *   A migration after which older relays no longer work names the lowest schema they need:
 *       -- @breaks-relay-below: <N>
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type pg from 'pg'

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url))

/** Session advisory lock key held while migrating. */
const MIGRATION_LOCK_SQL = `SELECT pg_advisory_lock(hashtextextended('relay.migrations', 0))`
const MIGRATION_UNLOCK_SQL = `SELECT pg_advisory_unlock(hashtextextended('relay.migrations', 0))`

export interface MigrationFile {
  version: number
  name: string
  file: string
  sql: string
  checksum: string
  blocking: string | null
  breaksRelayBelow: number | null
}

export interface AppliedMigration {
  version: number
  name: string
  checksum: string
  breaks_relay_below: number | null
  applied_at: string
}

export class RelaySchemaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RelaySchemaError'
  }
}

/** The migrations shipped with this build, in order. */
export function loadMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  const out: MigrationFile[] = []
  for (const file of files) {
    const m = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(file)
    if (!m) throw new RelaySchemaError(`migration file name must be NNNN_name.sql: ${file}`)
    const version = Number(m[1])
    // Line endings are normalized so a checkout on Windows has the same checksum.
    const sql = readFileSync(join(dir, file), 'utf8').replace(/\r\n/g, '\n')
    const blocking = /^--\s*@blocking:\s*(.+)$/m.exec(sql)?.[1]?.trim() ?? null
    const breaks = /^--\s*@breaks-relay-below:\s*(\d+)\s*$/m.exec(sql)?.[1]
    out.push({
      version,
      name: m[2],
      file,
      sql,
      checksum: createHash('sha256').update(sql, 'utf8').digest('hex'),
      blocking,
      breaksRelayBelow: breaks ? Number(breaks) : null,
    })
  }
  out.forEach((mig, i) => {
    if (mig.version !== i + 1) {
      throw new RelaySchemaError(`migrations must be numbered 0001, 0002, ... without gaps: ${mig.file}`)
    }
  })
  return out
}

/** The schema version this build of the relay is written for: its newest migration. */
export function expectedSchemaVersion(migrations: MigrationFile[] = loadMigrations()): number {
  return migrations.length === 0 ? 0 : migrations[migrations.length - 1].version
}

type Queryable = Pick<pg.ClientBase, 'query'>

async function readApplied(db: Queryable): Promise<AppliedMigration[] | null> {
  const exists = await db.query(`SELECT to_regclass('relay_meta.schema_migrations') IS NOT NULL AS ok`)
  if (!exists.rows[0]?.ok) return null
  const r = await db.query(
    `SELECT version, name, checksum, breaks_relay_below,
            to_char(applied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS applied_at
       FROM relay_meta.schema_migrations ORDER BY version`,
  )
  return r.rows as AppliedMigration[]
}

export interface MigrationStatus {
  applied: AppliedMigration[]
  pending: MigrationFile[]
  /** Applied migrations whose file is missing from this build (the database is newer). */
  unknown: AppliedMigration[]
  /** Applied migrations whose file differs from what was applied. */
  changed: number[]
}

export async function migrationStatus(db: Queryable, migrations: MigrationFile[] = loadMigrations()): Promise<MigrationStatus> {
  const applied = (await readApplied(db)) ?? []
  const byVersion = new Map(migrations.map((m) => [m.version, m]))
  const appliedVersions = new Set(applied.map((a) => a.version))
  return {
    applied,
    pending: migrations.filter((m) => !appliedVersions.has(m.version)),
    unknown: applied.filter((a) => !byVersion.has(a.version)),
    changed: applied.filter((a) => byVersion.has(a.version) && byVersion.get(a.version)!.checksum !== a.checksum).map((a) => a.version),
  }
}

export interface MigrateOptions {
  /** Apply migrations marked @blocking. Only with the explicit flag of the migration command. */
  allowBlocking?: boolean
  migrations?: MigrationFile[]
  /** Longest wait for a lock inside a migration before it fails (default 5 s). */
  lockTimeoutMs?: number
  log?: (line: string) => void
}

/**
 * Apply pending migrations. Must run as the schema owner, which is not a superuser. Refuses
 * before applying anything when an applied file changed, when the database has migrations this
 * build does not know, or when a pending migration is blocking and allowBlocking is not set.
 */
export async function migrate(client: pg.ClientBase, opts: MigrateOptions = {}): Promise<{ applied: number[] }> {
  const log = opts.log ?? (() => undefined)
  const migrations = opts.migrations ?? loadMigrations()
  const who = await client.query(
    `SELECT current_user AS name, r.rolsuper AS superuser FROM pg_roles r WHERE r.rolname = current_user`,
  )
  if (who.rows[0]?.superuser) {
    throw new RelaySchemaError(
      `migrations run as the schema owner role, not as a superuser (connected as ${who.rows[0].name})`,
    )
  }
  await client.query(MIGRATION_LOCK_SQL)
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS relay_meta`)
    await client.query(
      `CREATE TABLE IF NOT EXISTS relay_meta.schema_migrations (
         version integer PRIMARY KEY,
         name text NOT NULL,
         checksum text NOT NULL,
         blocking boolean NOT NULL,
         breaks_relay_below integer,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    )
    await client.query(`REVOKE ALL ON SCHEMA relay_meta FROM PUBLIC`)
    await client.query(`REVOKE ALL ON relay_meta.schema_migrations FROM PUBLIC`)
    await client.query(`GRANT USAGE ON SCHEMA relay_meta TO relay_app, relay_monitor`)
    await client.query(`GRANT SELECT ON relay_meta.schema_migrations TO relay_app, relay_monitor`)

    const status = await migrationStatus(client, migrations)
    if (status.changed.length > 0) {
      throw new RelaySchemaError(`applied migrations changed afterwards: ${status.changed.join(', ')} (migrations are forward-only)`)
    }
    if (status.unknown.length > 0) {
      throw new RelaySchemaError(
        `the database has migrations this build does not know: ${status.unknown.map((u) => u.version).join(', ')}`,
      )
    }
    const blocking = status.pending.filter((m) => m.blocking)
    if (blocking.length > 0 && !opts.allowBlocking) {
      throw new RelaySchemaError(
        `pending migrations are marked blocking: ${blocking.map((m) => `${m.file} (${m.blocking})`).join('; ')}; ` +
          'they run only with the explicit flag',
      )
    }
    const done: number[] = []
    for (const m of status.pending) {
      log(`applying ${m.file}${m.blocking ? ' (blocking)' : ''}`)
      await client.query('BEGIN')
      try {
        await client.query(`SET LOCAL lock_timeout = ${Math.max(100, Math.floor(opts.lockTimeoutMs ?? 5_000))}`)
        await client.query(m.sql)
        await client.query(
          `INSERT INTO relay_meta.schema_migrations (version, name, checksum, blocking, breaks_relay_below)
           VALUES ($1, $2, $3, $4, $5)`,
          [m.version, m.name, m.checksum, m.blocking !== null, m.breaksRelayBelow],
        )
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw err
      }
      done.push(m.version)
      log(`applied ${m.file}`)
    }
    return { applied: done }
  } finally {
    await client.query(MIGRATION_UNLOCK_SQL).catch(() => undefined)
  }
}

/**
 * The check the relay makes at start: the schema is at least the version this build is written
 * for, every migration this build knows was applied unchanged, and no newer migration has
 * declared that it breaks this build. Returns the database's schema version.
 */
export async function verifyRelaySchema(db: Queryable, migrations: MigrationFile[] = loadMigrations()): Promise<number> {
  const expected = expectedSchemaVersion(migrations)
  const applied = await readApplied(db)
  if (applied === null || applied.length === 0) {
    throw new RelaySchemaError(`the database has no relay schema; run the migration command (this build needs schema ${expected})`)
  }
  const current = applied[applied.length - 1].version
  if (current < expected) {
    throw new RelaySchemaError(`the database schema is at ${current}, this build needs ${expected}; run the migration command`)
  }
  const byVersion = new Map(migrations.map((m) => [m.version, m]))
  for (const a of applied) {
    const m = byVersion.get(a.version)
    if (m && m.checksum !== a.checksum) {
      throw new RelaySchemaError(`migration ${m.file} differs from the one applied to the database`)
    }
  }
  const breaking = applied.filter((a) => a.breaks_relay_below !== null && a.breaks_relay_below > expected)
  if (breaking.length > 0) {
    throw new RelaySchemaError(
      `the database schema (${current}) no longer supports this build (schema ${expected}): ` +
        `migration ${breaking[0].version} needs a relay for schema ${breaking[0].breaks_relay_below} or newer`,
    )
  }
  return current
}

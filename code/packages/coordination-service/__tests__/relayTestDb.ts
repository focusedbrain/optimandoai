/**
 * The database of a relay under test: a fresh PostgreSQL database on the throwaway test server
 * started by scripts/relay-pg-testdb.cjs (PostgreSQL is the relay's only store).
 *
 *   const db = await createRelayTestDb()
 *   createServer({ ...config, pg: db.pg })     // the relay connects as relay_app
 *   await db.count('SELECT count(*) FROM relay.capsule WHERE handshake_id = $1', [id])
 *   await db.dispose()                          // drops the database
 *
 * Inspection and test set-up (backdating a row, wiping tables) run as relay_owner, which owns the
 * tables; the relay itself never gets more than relay_app. Without the test server the call fails
 * with a message naming the command to start it.
 */
import pg from 'pg'
import { pgClientOptions, type PgConnectionConfig } from '../src/pgConfig.js'
import { createTestDatabase, pgTestAvailable } from './postgres/pgTestDb'

export interface RelayTestDb {
  /** The relay's connection settings (relay_app). */
  readonly pg: PgConnectionConfig
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  /** The first column of the first row, as a number (for SELECT count(*) ...). */
  count(sql: string, params?: unknown[]): Promise<number>
  /** Remove every row the relay keeps, between tests that share one relay. */
  wipe(): Promise<void>
  dispose(): Promise<void>
}

export const RELAY_TABLES = [
  'relay.capsule_state',
  'relay.ingest_ack_route',
  'relay.capsule',
  'relay.health_report',
  'relay.handshake',
  'relay.handshake_closed',
  'relay.pairing_code',
  'relay.monthly_quota',
] as const

export async function createRelayTestDb(): Promise<RelayTestDb> {
  if (!pgTestAvailable()) {
    throw new Error(
      'The relay tests need the test PostgreSQL: run them through `node scripts/relay-pg-testdb.cjs run -- <command>` ' +
        '(or `pnpm test:relay`), which starts it with podman.',
    )
  }
  const db = await createTestDatabase()
  const pool = new pg.Pool({ ...pgClientOptions(db.owner, 'relay-test-inspect'), max: 2 })
  const query = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await pool.query(sql, params)).rows as T[]
  return {
    pg: db.app,
    query,
    async count(sql, params) {
      const rows = await query<Record<string, unknown>>(sql, params)
      const first = rows[0] ? Object.values(rows[0])[0] : 0
      return Number(first ?? 0)
    },
    async wipe() {
      await pool.query(`TRUNCATE ${RELAY_TABLES.join(', ')}`)
    },
    async dispose() {
      await pool.end().catch(() => undefined)
      await db.drop()
    },
  }
}

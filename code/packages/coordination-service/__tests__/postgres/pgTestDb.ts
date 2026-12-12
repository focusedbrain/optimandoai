/**
 * Test databases on the throwaway PostgreSQL started by scripts/relay-pg-testdb.cjs.
 *
 * createTestDatabase() makes a fresh database, prepares it the way the provisioning tool will
 * (db/bootstrap.sql as superuser, then the migrations as relay_owner) and returns connection
 * settings for each role. Role setup is cluster-wide, so it is serialized across test workers.
 */
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { makePgConnectionConfig, pgClientOptions, type PgConnectionConfig } from '../../src/pgConfig.js'
import { migrate } from '../../src/pgMigrations.js'

const BOOTSTRAP_SQL = fileURLToPath(new URL('../../db/bootstrap.sql', import.meta.url))
export const RELAY_ROLES = ['relay_owner', 'relay_app', 'relay_monitor', 'relay_backup'] as const
export type RelayRole = (typeof RELAY_ROLES)[number]

export function pgTestAvailable(): boolean {
  return Boolean(process.env.RELAY_TEST_PG_PORT && process.env.RELAY_TEST_PG_ADMIN_PASSWORD_FILE)
}

function secret(envName: string): string {
  const p = process.env[envName]
  if (!p) throw new Error(`${envName} is not set: run the tests through scripts/relay-pg-testdb.cjs`)
  return readFileSync(p, 'utf8').trim()
}

/** `port`: another PostgreSQL on 127.0.0.1 with the same admin password (the outage test's own). */
export function connectionFor(database: string, user: string, password: string, port?: number): PgConnectionConfig {
  return makePgConnectionConfig(
    {
      host: process.env.RELAY_TEST_PG_HOST ?? '127.0.0.1',
      port: port ?? Number(process.env.RELAY_TEST_PG_PORT),
      database,
      user,
      sslmode: 'disable',
      ssl_root_cert_file: null,
      ssl_servername: null,
      pool_max: 10,
      connect_timeout_ms: 10_000,
      statement_timeout_ms: 30_000,
    },
    password,
  )
}

export function adminConnection(database = 'postgres', port?: number): PgConnectionConfig {
  return connectionFor(database, 'postgres', secret('RELAY_TEST_PG_ADMIN_PASSWORD_FILE'), port)
}

/** The superuser password of the test PostgreSQL (for a second container of the same image). */
export function adminPassword(): string {
  return secret('RELAY_TEST_PG_ADMIN_PASSWORD_FILE')
}

export function roleConnection(database: string, role: RelayRole, port?: number): PgConnectionConfig {
  return connectionFor(database, role, secret('RELAY_TEST_PG_ROLES_PASSWORD_FILE'), port)
}

export async function withClient<T>(cfg: PgConnectionConfig, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(pgClientOptions(cfg, 'relay-test'))
  await c.connect()
  try {
    return await fn(c)
  } finally {
    await c.end().catch(() => undefined)
  }
}

export interface TestDatabase {
  database: string
  app: PgConnectionConfig
  owner: PgConnectionConfig
  admin: PgConnectionConfig
  role(role: RelayRole): PgConnectionConfig
  drop(): Promise<void>
}

export async function createTestDatabase(opts: { migrate?: boolean; port?: number } = {}): Promise<TestDatabase> {
  const port = opts.port
  const database = `relay_t_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
  const rolesPassword = secret('RELAY_TEST_PG_ROLES_PASSWORD_FILE')
  const bootstrap = readFileSync(BOOTSTRAP_SQL, 'utf8')
  await withClient(adminConnection('postgres', port), async (admin) => {
    await admin.query(`CREATE DATABASE ${database}`)
    // Cluster-wide role setup, serialized across workers by a lock in database "postgres".
    await admin.query(`SELECT pg_advisory_lock(7203001)`)
    try {
      await withClient(adminConnection(database, port), async (db) => {
        await db.query(bootstrap)
        for (const role of RELAY_ROLES) {
          await db.query(`ALTER ROLE ${role} LOGIN PASSWORD ${pg.escapeLiteral(rolesPassword)}`)
        }
      })
    } finally {
      await admin.query(`SELECT pg_advisory_unlock(7203001)`)
    }
  })
  const owner = roleConnection(database, 'relay_owner', port)
  if (opts.migrate !== false) {
    await withClient(owner, (c) => migrate(c))
  }
  return {
    database,
    app: roleConnection(database, 'relay_app', port),
    owner,
    admin: adminConnection(database, port),
    role: (r) => roleConnection(database, r, port),
    async drop() {
      await withClient(adminConnection('postgres', port), (admin) => admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`))
    },
  }
}

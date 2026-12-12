/**
 * Coordination Service — schema migration command (PostgreSQL). Entry point: pgMigrateCli.ts.
 *
 *   node dist/pgMigrateCli.js status
 *   node dist/pgMigrateCli.js apply [--allow-blocking]
 *
 * Connects as the schema owner (default relay_owner). Settings: COORD_PG_MIGRATE_<X>, falling
 * back to COORD_PG_<X> for HOST, PORT, DATABASE, SSLMODE, SSL_ROOT_CERT_FILE, SSL_SERVERNAME.
 * The password is read from COORD_PG_MIGRATE_PASSWORD_FILE only. Nothing secret is printed.
 *
 * Exit codes: 0 done (or nothing to do), 1 error, 2 refused (blocking migration without the flag,
 * a changed or unknown migration).
 */

import pg from 'pg'
import { describePgTarget, loadPgConnectionConfig, pgClientOptions } from './pgConfig.js'
import { expectedSchemaVersion, loadMigrations, migrate, migrationStatus, RelaySchemaError } from './pgMigrations.js'

const SHARED = ['HOST', 'PORT', 'DATABASE', 'SSLMODE', 'SSL_ROOT_CERT_FILE', 'SSL_SERVERNAME', 'CONNECT_TIMEOUT_MS']

function migrateEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const k of SHARED) {
    const v = env[`COORD_PG_MIGRATE_${k}`] ?? env[`COORD_PG_${k}`]
    if (v !== undefined) out[`COORD_PG_MIGRATE_${k}`] = v
  }
  for (const k of ['USER', 'PASSWORD_FILE', 'PASSWORD', 'URL', 'CONNECTION_STRING']) {
    const v = env[`COORD_PG_MIGRATE_${k}`]
    if (v !== undefined) out[`COORD_PG_MIGRATE_${k}`] = v
  }
  return out
}

export async function runMigrateCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [command, ...rest] = argv
  if (command !== 'status' && command !== 'apply') {
    console.error('usage: pgMigrateCli status | apply [--allow-blocking]')
    return 1
  }
  const unknownFlags = rest.filter((a) => a !== '--allow-blocking')
  if (unknownFlags.length > 0 || (command === 'status' && rest.length > 0)) {
    console.error(`unknown arguments: ${rest.join(' ')}`)
    return 1
  }
  const allowBlocking = rest.includes('--allow-blocking')

  const cfg = loadPgConnectionConfig(migrateEnv(env), { prefix: 'COORD_PG_MIGRATE_', defaultUser: 'relay_owner' })
  const migrations = loadMigrations()
  console.log(`database: ${describePgTarget(cfg)}`)
  console.log(`this build: schema ${expectedSchemaVersion(migrations)} (${migrations.length} migration files)`)

  const client = new pg.Client(pgClientOptions(cfg, 'beap-relay-migrate'))
  await client.connect()
  try {
    const st = await migrationStatus(client, migrations)
    console.log(`applied: ${st.applied.length === 0 ? 'none' : st.applied.map((a) => a.version).join(', ')}`)
    console.log(
      `pending: ${st.pending.length === 0 ? 'none' : st.pending.map((m) => (m.blocking ? `${m.file} [blocking: ${m.blocking}]` : m.file)).join(', ')}`,
    )
    if (st.changed.length > 0) console.log(`CHANGED after apply: ${st.changed.join(', ')}`)
    if (st.unknown.length > 0) console.log(`unknown to this build: ${st.unknown.map((u) => u.version).join(', ')}`)
    if (command === 'status') return st.changed.length > 0 || st.unknown.length > 0 ? 2 : 0

    const r = await migrate(client, { allowBlocking, migrations, log: (l) => console.log(l) })
    console.log(r.applied.length === 0 ? 'nothing to apply' : `applied: ${r.applied.join(', ')}`)
    return 0
  } catch (err) {
    if (err instanceof RelaySchemaError) {
      console.error(`refused: ${err.message}`)
      return 2
    }
    throw err
  } finally {
    await client.end().catch(() => undefined)
  }
}

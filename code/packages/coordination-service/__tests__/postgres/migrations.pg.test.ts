/**
 * PostgreSQL: migration runner and the relay's start checks (B2, B5, S6.5).
 * Runs against the test PostgreSQL only.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  expectedSchemaVersion,
  loadMigrations,
  migrate,
  migrationStatus,
  verifyRelaySchema,
  MIGRATIONS_DIR,
} from '../../src/pgMigrations.js'
import { createPostgresRelayStore } from '../../src/postgresRelayStore.js'
import { connectionFor } from './pgTestDb'
import { createTestDatabase, pgTestAvailable, withClient, type TestDatabase } from './pgTestDb'

/** A migrations directory: the shipped ones plus extra files. */
function migrationsWith(extra: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-mig-'))
  for (const m of loadMigrations()) copyFileSync(join(MIGRATIONS_DIR, m.file), join(dir, m.file))
  for (const [name, sql] of Object.entries(extra)) writeFileSync(join(dir, name), sql)
  return dir
}

describe.skipIf(!pgTestAvailable())('PostgreSQL migrations and start checks', () => {
  const dbs: TestDatabase[] = []
  const fresh = async (opts: { migrate?: boolean } = {}) => {
    const d = await createTestDatabase(opts)
    dbs.push(d)
    return d
  }
  afterAll(async () => {
    for (const d of dbs) await d.drop()
  })

  test('migrating twice applies nothing the second time; the relay schema then fits this build', async () => {
    const db = await fresh({ migrate: false })
    await withClient(db.owner, async (c) => {
      expect((await migrate(c)).applied).toEqual(loadMigrations().map((m) => m.version))
      expect((await migrate(c)).applied).toEqual([])
      expect(await verifyRelaySchema(c)).toBe(expectedSchemaVersion())
    })
  })

  test('migrations are refused as a superuser', async () => {
    const db = await fresh({ migrate: false })
    await withClient(db.admin, async (c) => {
      await expect(migrate(c)).rejects.toThrow(/not as a superuser/)
    })
  })

  test('a migration marked blocking is refused without the explicit flag and applied with it', async () => {
    const db = await fresh()
    const next = String(expectedSchemaVersion() + 1).padStart(4, '0')
    const dir = migrationsWith({ [`${next}_blocking_test.sql`]: `-- @blocking: rewrites a large table\nCREATE TABLE relay.blocking_test (a int);\n` })
    const migrations = loadMigrations(dir)
    await withClient(db.owner, async (c) => {
      await expect(migrate(c, { migrations })).rejects.toThrow(/marked blocking/)
      expect((await migrationStatus(c, migrations)).pending.map((m) => m.version)).toEqual([Number(next)])
      expect((await migrate(c, { migrations, allowBlocking: true })).applied).toEqual([Number(next)])
    })
  })

  test('an applied migration that changed afterwards is refused, by the runner and at relay start', async () => {
    const db = await fresh()
    const first = loadMigrations()[0]
    const dir = migrationsWith({})
    writeFileSync(join(dir, first.file), first.sql + '\n-- edited\n')
    const migrations = loadMigrations(dir)
    await withClient(db.owner, async (c) => {
      await expect(migrate(c, { migrations })).rejects.toThrow(/changed afterwards/)
      await expect(verifyRelaySchema(c, migrations)).rejects.toThrow(/differs from the one applied/)
    })
  })

  test('the relay refuses to start on a database without the schema, or behind this build', async () => {
    const empty = await fresh({ migrate: false })
    await expect(createPostgresRelayStore(empty.app, { log: () => undefined }).init()).rejects.toThrow(/no relay schema/)

    const db = await fresh()
    const next = String(expectedSchemaVersion() + 1).padStart(4, '0')
    const newer = loadMigrations(migrationsWith({ [`${next}_add_column.sql`]: `ALTER TABLE relay.ops_status ADD COLUMN note text;\n` }))
    await expect(createPostgresRelayStore(db.app, { migrations: newer, log: () => undefined }).init()).rejects.toThrow(
      /schema is at .*needs/,
    )
  })

  test('a newer schema that keeps compatibility is accepted by the previous build; one that breaks it is refused', async () => {
    const db = await fresh()
    const v = expectedSchemaVersion()
    const n1 = String(v + 1).padStart(4, '0')
    const n2 = String(v + 2).padStart(4, '0')
    const compatible = loadMigrations(migrationsWith({ [`${n1}_add.sql`]: `ALTER TABLE relay.ops_status ADD COLUMN note text;\n` }))
    await withClient(db.owner, (c) => migrate(c, { migrations: compatible }))
    // The previous build (this one) still starts.
    const s = createPostgresRelayStore(db.app, { log: () => undefined })
    await s.init()
    await s.close()

    const breaking = loadMigrations(
      migrationsWith({
        [`${n1}_add.sql`]: `ALTER TABLE relay.ops_status ADD COLUMN note text;\n`,
        [`${n2}_drop.sql`]: `-- @breaks-relay-below: ${v + 2}\nALTER TABLE relay.ops_status DROP COLUMN note;\n`,
      }),
    )
    await withClient(db.owner, (c) => migrate(c, { migrations: breaking }))
    await expect(createPostgresRelayStore(db.app, { log: () => undefined }).init()).rejects.toThrow(/no longer supports this build/)
  })

  test('the relay refuses to connect as a superuser', async () => {
    const db = await fresh()
    await expect(createPostgresRelayStore(db.admin, { log: () => undefined }).init()).rejects.toThrow(/must not connect as a superuser/)
  })

  test('the relay refuses to start when the database is not reachable, naming the target but no secret', async () => {
    const cfg = connectionFor('relay', 'relay_app', 'not-the-password-xyz')
    const unreachable = { ...cfg, port: 1 } as typeof cfg
    Object.defineProperty(unreachable, 'password', { value: 'not-the-password-xyz', enumerable: false })
    let err: Error | undefined
    await createPostgresRelayStore(unreachable, { log: () => undefined })
      .init()
      .catch((e) => (err = e))
    expect(err?.message).toMatch(/not reachable \(relay_app@127\.0\.0\.1:1\/relay/)
    expect(err?.message).not.toContain('not-the-password-xyz')
  })
})

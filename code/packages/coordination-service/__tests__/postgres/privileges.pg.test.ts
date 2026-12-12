/**
 * PostgreSQL: rights of each role, per table (supplement S6.2). Runs against the test
 * PostgreSQL only (scripts/relay-pg-testdb.cjs); skipped otherwise.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { createTestDatabase, pgTestAvailable, withClient, type TestDatabase } from './pgTestDb'

const WRITTEN_ONCE = ['capsule', 'removal_log', 'handshake_closed'] as const
const CHANGED = ['capsule_state', 'ingest_ack_route', 'handshake', 'pairing_code', 'health_report', 'monthly_quota', 'ops_status'] as const
const ALL_TABLES = [...WRITTEN_ONCE, ...CHANGED]

/** One valid row per table, as SQL (inserted by the owner for the refusal tests). */
const SEED = `
  INSERT INTO relay.capsule (id, handshake_id, sender_user_id, recipient_user_id, capsule_json, expires_at)
    VALUES ('c1', 'h1', 's', 'r', '{}', now() + interval '1 day');
  INSERT INTO relay.capsule_state (capsule_id) VALUES ('c1');
  INSERT INTO relay.ingest_ack_route (capsule_id, handshake_id, sender_user_id, recipient_user_id) VALUES ('c0', 'h1', 's', 'r');
  INSERT INTO relay.handshake (handshake_id, initiator_user_id, acceptor_user_id) VALUES ('h1', 's', 'r');
  INSERT INTO relay.pairing_code (user_id, pairing_code, instance_id, device_name) VALUES ('u', '123456', 'i', 'n');
  INSERT INTO relay.health_report VALUES ('h1', 'd', 'u', 'ok', NULL, NULL, now());
  INSERT INTO relay.monthly_quota VALUES ('u', '2026-12', 1);
  INSERT INTO relay.removal_log (table_name, row_key, rule) VALUES ('capsule', 'c0', 'expired');
  INSERT INTO relay.ops_status (singleton) VALUES (true);
  INSERT INTO relay.handshake_closed (id_hash, reason) VALUES (relay.closed_key('h0'), 'revoked');
`

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p
    return 'ok'
  } catch (e: any) {
    return String(e?.code ?? e?.message)
  }
}

describe.skipIf(!pgTestAvailable())('PostgreSQL roles and rights (S6.2)', () => {
  let db: TestDatabase
  beforeAll(async () => {
    db = await createTestDatabase()
    await withClient(db.owner, (c) => c.query(SEED))
  }, 60_000)
  afterAll(async () => {
    await db?.drop()
  })

  test('relay_app owns nothing and is not a superuser; no role but the owner owns relay objects', async () => {
    const r = await withClient(db.admin, (c) =>
      c.query(`
        SELECT
          (SELECT count(*) FROM pg_class WHERE relowner = 'relay_app'::regrole) AS rel,
          (SELECT count(*) FROM pg_proc WHERE proowner = 'relay_app'::regrole) AS proc,
          (SELECT count(*) FROM pg_namespace WHERE nspowner = 'relay_app'::regrole) AS nsp,
          (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname IN ('relay', 'relay_meta') AND c.relowner <> 'relay_owner'::regrole) AS foreign_owned,
          (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname = 'relay_app') AS elevated`),
    )
    expect(r.rows[0]).toEqual({ rel: '0', proc: '0', nsp: '0', foreign_owned: '0', elevated: false })
  })

  test('relay_app cannot create, alter or drop anything', async () => {
    await withClient(db.app, async (c) => {
      expect(await code(c.query(`CREATE TABLE relay.x (a int)`))).toBe('42501')
      expect(await code(c.query(`CREATE TABLE public.x (a int)`))).toBe('42501')
      expect(await code(c.query(`CREATE SCHEMA x`))).toBe('42501')
      expect(await code(c.query(`CREATE TEMP TABLE x (a int)`))).toBe('42501')
      expect(await code(c.query(`CREATE FUNCTION relay.f() RETURNS int LANGUAGE sql AS 'SELECT 1'`))).toBe('42501')
      expect(await code(c.query(`ALTER TABLE relay.capsule ADD COLUMN x int`))).toBe('42501')
      expect(await code(c.query(`DROP TABLE relay.capsule`))).toBe('42501')
      expect(await code(c.query(`DROP FUNCTION relay.store_capsule`))).toBe('42501')
    })
  })

  for (const table of ALL_TABLES) {
    test(`relay.${table}: relay_app may SELECT${table === 'removal_log' ? ' nothing' : ''}; INSERT, UPDATE, DELETE and TRUNCATE are refused`, async () => {
      await withClient(db.app, async (c) => {
        expect(await code(c.query(`SELECT * FROM relay.${table} LIMIT 1`))).toBe(table === 'removal_log' ? '42501' : 'ok')
        expect(await code(c.query(`INSERT INTO relay.${table} DEFAULT VALUES`))).toBe('42501')
        expect(await code(c.query(`UPDATE relay.${table} SET ${firstColumn(table)} = ${firstColumn(table)}`))).toBe('42501')
        expect(await code(c.query(`DELETE FROM relay.${table}`))).toBe('42501')
        expect(await code(c.query(`TRUNCATE relay.${table} CASCADE`))).toBe('42501')
      })
    })
  }

  for (const table of WRITTEN_ONCE) {
    test(`relay.${table} is written once: UPDATE, DELETE and TRUNCATE are refused even for a superuser`, async () => {
      await withClient(db.admin, async (c) => {
        for (const sql of [
          `UPDATE relay.${table} SET ${firstColumn(table)} = ${firstColumn(table)}`,
          `DELETE FROM relay.${table}`,
          `TRUNCATE relay.${table} CASCADE`,
        ]) {
          let err: any
          await c.query(sql).catch((e) => (err = e))
          expect(err?.code, sql).toBe('42501')
          expect(String(err?.message)).toMatch(/rows are written once/)
        }
      })
    })
  }

  test('relay_monitor reads only the ops status (and the schema version)', async () => {
    await withClient(db.role('relay_monitor'), async (c) => {
      expect(await code(c.query(`SELECT * FROM relay.ops_status`))).toBe('ok')
      expect(await code(c.query(`SELECT max(version) FROM relay_meta.schema_migrations`))).toBe('ok')
      for (const t of ALL_TABLES.filter((x) => x !== 'ops_status')) {
        expect(await code(c.query(`SELECT 1 FROM relay.${t} LIMIT 1`)), t).toBe('42501')
      }
      expect(await code(c.query(`SELECT relay.mark_pushed('c1')`))).toBe('42501')
    })
  })

  test('relay_backup can only record a backup result', async () => {
    await withClient(db.role('relay_backup'), async (c) => {
      expect(await code(c.query(`SELECT relay.record_backup(true, now())`))).toBe('ok')
      for (const t of ALL_TABLES) {
        expect(await code(c.query(`SELECT 1 FROM relay.${t} LIMIT 1`)), t).toBe('42501')
      }
      expect(await code(c.query(`SELECT relay.record_volume_status(true)`))).toBe('42501')
      expect(await code(c.query(`SELECT relay.mark_pushed('c1')`))).toBe('42501')
    })
  })

  test('relay_app may run only the relay functions, not the provisioning ones', async () => {
    await withClient(db.app, async (c) => {
      expect(await code(c.query(`SELECT relay.mark_pushed('c1')`))).toBe('ok')
      expect(await code(c.query(`SELECT relay.record_volume_status(true)`))).toBe('42501')
      expect(await code(c.query(`SELECT relay.record_backup(true, now())`))).toBe('42501')
      expect(await code(c.query(`SELECT relay.refuse_change_of_written_once_row()`))).not.toBe('ok')
    })
  })

  test('nobody else may connect to the relay database', async () => {
    const r = await withClient(db.admin, (c) =>
      c.query(`SELECT has_database_privilege('public', current_database(), 'CONNECT') AS pub,
                      has_database_privilege('public', current_database(), 'TEMP') AS tmp`),
    )
    expect(r.rows[0]).toEqual({ pub: false, tmp: false })
  })
})

function firstColumn(table: string): string {
  const map: Record<string, string> = {
    capsule: 'handshake_id',
    removal_log: 'rule',
    handshake_closed: 'reason',
    capsule_state: 'pushed_at',
    ingest_ack_route: 'sender_device_id',
    handshake: 'initiator_device_name',
    pairing_code: 'device_name',
    health_report: 'reason',
    monthly_quota: 'used',
    ops_status: 'data_volume_encrypted',
  }
  return map[table]
}

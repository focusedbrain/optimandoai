/**
 * PostgreSQL: decision D-A (no e-mail address, fingerprints taken over only by the matching
 * verified account) and the retention rules (last use, unmatched e-mail routes, quota months,
 * orphaned health reports, removal_log). Runs against the test PostgreSQL only; skipped otherwise.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { pgClientOptions } from '../../src/pgConfig.js'
import { createTestDatabase, pgTestAvailable, withClient, type TestDatabase } from './pgTestDb'

const fp = (n: number) => `efp1:${String(n).padStart(64, '0')}`

describe.skipIf(!pgTestAvailable())('PostgreSQL: e-mail routes and retention', () => {
  let db: TestDatabase
  let app: pg.Pool
  beforeAll(async () => {
    db = await createTestDatabase()
    app = new pg.Pool({ ...pgClientOptions(db.app, 'relay-test'), max: 5 })
  }, 60_000)
  afterAll(async () => {
    await app?.end()
    await db?.drop()
  })

  const reg = (hs: string, ini: string, acc: string, caller: string, routes: string[] | null, verified: boolean) =>
    app
      .query(
        `SELECT relay.register_handshake($1, $2, $3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, $4, 'https://iss.invalid', $5::text[], $6) AS o`,
        [hs, ini, acc, caller, routes, verified],
      )
      .then((r) => r.rows[0].o as string)
  const sides = (hs: string) =>
    app.query(`SELECT initiator_user_id AS i, acceptor_user_id AS a FROM relay.handshake WHERE handshake_id = $1`, [hs]).then((r) => r.rows[0])

  test('the handshake table has no e-mail column and there is no token cache', async () => {
    const cols = await app.query(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'relay' AND column_name ILIKE '%email%'`,
    )
    expect(cols.rows).toEqual([])
    const t = await app.query(`SELECT to_regclass('relay.token_cache') AS t`)
    expect(t.rows[0].t).toBeNull()
  })

  test('an e-mail route is taken over only by the verified account with that fingerprint; typed refusals', async () => {
    const hs = `hs-${randomUUID()}`
    expect(await reg(hs, 'alice', fp(1), 'alice', null, false)).toBe('ok')
    expect(await reg(hs, 'alice', 'mallory', 'mallory', [fp(2)], true)).toBe('email_route_mismatch')
    expect(await reg(hs, 'alice', 'bob', 'bob', [fp(1)], false)).toBe('email_not_verified')
    expect(await sides(hs)).toEqual({ i: 'alice', a: fp(1) })
    expect(await reg(hs, 'alice', 'bob', 'bob', [fp(9), fp(1)], true)).toBe('ok')
    expect(await sides(hs)).toEqual({ i: 'alice', a: 'bob' })
    // An account id is never replaced by an e-mail route.
    expect(await reg(hs, 'alice', fp(1), 'alice', null, false)).toBe('ok')
    expect(await sides(hs)).toEqual({ i: 'alice', a: 'bob' })
  })

  test('last use: a capsule and a health report move last_used_day to today', async () => {
    const hs = `hs-${randomUUID()}`
    expect(await reg(hs, 'alice', 'bob', 'alice', null, false)).toBe('ok')
    const age = () => withClient(db.owner, (c) => c.query(`UPDATE relay.handshake SET last_used_day = current_date - 5 WHERE handshake_id = $1`, [hs]))
    const day = () => app.query(`SELECT (last_used_day = current_date) AS today FROM relay.handshake WHERE handshake_id = $1`, [hs]).then((r) => r.rows[0].today)
    await age()
    expect(await day()).toBe(false)
    await app.query(`SELECT relay.store_capsule($1, $2, 'alice', 'bob', NULL, '{}', 7, NULL, NULL, NULL, NULL)`, [randomUUID(), hs])
    expect(await day()).toBe(true)
    await age()
    await app.query(`SELECT relay.upsert_health_report($1, 'd1', 'alice', 'ok', NULL, NULL)`, [hs])
    expect(await day()).toBe(true)
  })

  test('removal rules: unmatched e-mail routes, stale handshakes with their reports, past quota months, orphaned reports, old removal_log', async () => {
    const unmatched = `hs-${randomUUID()}`
    const young = `hs-${randomUUID()}`
    const stale = `hs-${randomUUID()}`
    await withClient(db.owner, async (c) => {
      await c.query(
        `INSERT INTO relay.handshake (handshake_id, initiator_user_id, acceptor_user_id, created_at, last_used_day) VALUES
           ($1, 'alice', $4, now() - interval '8 days', current_date),
           ($2, 'alice', $4, now() - interval '1 day', current_date),
           ($3, 'alice', 'bob', now() - interval '60 days', current_date - 31)`,
        [unmatched, young, stale, fp(3)],
      )
      await c.query(
        `INSERT INTO relay.health_report VALUES ($1, 'd', 'alice', 'ok', NULL, NULL, now()), ($2, 'd', 'alice', 'ok', NULL, NULL, now()),
                                                ('hs-never-registered', 'd', 'alice', 'ok', NULL, NULL, now())`,
        [unmatched, stale],
      )
      await c.query(
        `INSERT INTO relay.monthly_quota VALUES
           ('q', to_char(now() - interval '2 months', 'YYYY-MM'), 3),
           ('q', to_char(now() - interval '1 month', 'YYYY-MM'), 3),
           ('q', to_char(now(), 'YYYY-MM'), 3)`,
      )
      await c.query(`INSERT INTO relay.removal_log (removed_at, table_name, row_key, rule) VALUES (now() - interval '91 days', 'capsule', 'very-old', 'expired')`)
    })
    expect((await app.query(`SELECT relay.remove_unmatched_email_routes(604800) AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_stale_handshakes(2592000) AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_past_quota_months() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_orphaned_health_reports() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_old_removal_log() AS n`)).rows[0].n).toBe(1)

    const hs = await app.query(`SELECT handshake_id FROM relay.handshake WHERE handshake_id = ANY ($1::text[])`, [[unmatched, young, stale]])
    expect(hs.rows.map((r) => r.handshake_id)).toEqual([young])
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.health_report WHERE handshake_id = ANY ($1::text[])`, [[unmatched, stale, 'hs-never-registered']])).rows[0].n).toBe(0)
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.monthly_quota WHERE user_id = 'q'`)).rows[0].n).toBe(2)
    const log = await withClient(db.admin, (c) =>
      c.query(
        `SELECT table_name, rule FROM relay.removal_log WHERE row_key IN ($1, $2, $1 || '/d', $2 || '/d', 'hs-never-registered/d', 'very-old') ORDER BY seq`,
        [unmatched, stale],
      ),
    )
    expect(log.rows).toEqual([
      { table_name: 'handshake', rule: 'email_route_unmatched' },
      { table_name: 'health_report', rule: 'handshake_removed' },
      { table_name: 'handshake', rule: 'unused_for_ttl' },
      { table_name: 'health_report', rule: 'handshake_removed' },
      { table_name: 'health_report', rule: 'handshake_gone' },
    ])
  })
})

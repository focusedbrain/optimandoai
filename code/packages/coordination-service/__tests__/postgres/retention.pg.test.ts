/**
 * PostgreSQL: decision D-A (no e-mail address, fingerprints taken over only by the matching
 * verified account) and the retention rules (no removal by inactivity, unmatched e-mail routes,
 * quota months, orphaned health reports, removal_log). Runs against the test PostgreSQL only; skipped otherwise.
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

  test('Q7: no removal by inactivity; the day of last use is not kept', async () => {
    const cols = await app.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'relay' AND table_name = 'handshake' AND column_name = 'last_used_day'`,
    )
    expect(cols.rows).toEqual([])
    const fn = await app.query(`SELECT to_regproc('relay.remove_stale_handshakes') AS f`)
    expect(fn.rows[0].f).toBeNull()
  })

  test('removal rules: unmatched e-mail routes, past quota months, orphaned reports, old removal_log; an old unused handshake stays', async () => {
    const unmatched = `hs-${randomUUID()}`
    const young = `hs-${randomUUID()}`
    const stale = `hs-${randomUUID()}`
    await withClient(db.owner, async (c) => {
      await c.query(
        `INSERT INTO relay.handshake (handshake_id, initiator_user_id, acceptor_user_id, created_at) VALUES
           ($1, 'alice', $4, now() - interval '8 days'),
           ($2, 'alice', $4, now() - interval '1 day'),
           ($3, 'alice', 'bob', now() - interval '3 years')`,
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
    expect((await app.query(`SELECT relay.remove_past_quota_months() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_orphaned_health_reports() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_old_removal_log() AS n`)).rows[0].n).toBe(1)

    const hs = await app.query(`SELECT handshake_id FROM relay.handshake WHERE handshake_id = ANY ($1::text[])`, [[unmatched, young, stale]])
    expect(hs.rows.map((r) => r.handshake_id).sort()).toEqual([young, stale].sort())
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.health_report WHERE handshake_id = ANY ($1::text[])`, [[unmatched, 'hs-never-registered']])).rows[0].n).toBe(0)
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.health_report WHERE handshake_id = $1`, [stale])).rows[0].n).toBe(1)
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
      { table_name: 'health_report', rule: 'handshake_gone' },
    ])
  })
})

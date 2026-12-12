/**
 * PostgreSQL: decision D-A (no e-mail address, fingerprints taken over only by the matching
 * verified account), who may change a handshake row, and the retention rules (no removal by
 * inactivity, closed invitations, closed ids, revoke, quota months, orphaned health reports,
 * removal_log). Runs against the test PostgreSQL only; skipped otherwise.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { pgClientOptions } from '../../src/pgConfig.js'
import { closedHandshakeKey } from '../../src/handshakeRegistry.js'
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
        `SELECT o_outcome AS o FROM relay.register_handshake($1, $2, $3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, $4, 'https://iss.invalid', $5::text[], $6, false)`,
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

  test('closed_key is the relay\'s closedHandshakeKey', async () => {
    const id = `hs-${randomUUID()}`
    expect((await app.query(`SELECT relay.closed_key($1) AS k`, [id])).rows[0].k).toBe(closedHandshakeKey(id))
  })

  test('only a party changes a row, only its own side; what it sends for the other side is listed in o_ignored', async () => {
    const hs = `hs-${randomUUID()}`
    const full = (caller: string, ini: string, acc: string, iniDev: string | null, accDev: string | null) =>
      app
        .query(
          `SELECT o_outcome, o_ignored FROM relay.register_handshake($1, $2, $3, $4, $5, NULL, NULL, NULL, NULL, NULL, NULL, $6, 'https://iss.invalid', NULL, false, false)`,
          [hs, ini, acc, iniDev, accDev, caller],
        )
        .then((r) => r.rows[0])
    expect(await full('alice', 'alice', 'bob', 'da', null)).toEqual({ o_outcome: 'ok', o_ignored: [] })
    expect(await full('carol', 'carol', 'bob', null, null)).toEqual({ o_outcome: 'handshake_not_party', o_ignored: [] })
    expect(await full('carol', 'alice', 'carol', null, null)).toEqual({ o_outcome: 'handshake_not_party', o_ignored: [] })
    expect(await full('bob', 'alice', 'bob', 'dx', 'db')).toEqual({ o_outcome: 'ok', o_ignored: ['initiator_device_id'] })
    const row = await app.query(`SELECT initiator_user_id, acceptor_user_id, initiator_device_id, acceptor_device_id FROM relay.handshake WHERE handshake_id = $1`, [hs])
    expect(row.rows[0]).toEqual({ initiator_user_id: 'alice', acceptor_user_id: 'bob', initiator_device_id: 'da', acceptor_device_id: 'db' })
  })

  test('an invitation is open 30 days; after that it is closed (invitation_expired) until the initiator renews it', async () => {
    const hs = `hs-${randomUUID()}`
    expect(await reg(hs, 'alice', fp(5), 'alice', null, false)).toBe('ok')
    const end = await app.query(`SELECT invitation_expires_at - now() AS left FROM relay.handshake WHERE handshake_id = $1`, [hs])
    expect(end.rows[0].left.days).toBeGreaterThanOrEqual(29)
    await withClient(db.owner, (c) => c.query(`UPDATE relay.handshake SET invitation_expires_at = now() - interval '1 day' WHERE handshake_id = $1`, [hs]))
    expect(await reg(hs, 'alice', 'bob', 'bob', [fp(5)], true)).toBe('invitation_expired')
    const renew = (caller: string) =>
      app
        .query(
          `SELECT o_outcome, o_ignored FROM relay.register_handshake($1, 'alice', $2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, $3, 'https://iss.invalid', NULL, false, true)`,
          [hs, fp(5), caller],
        )
        .then((r) => r.rows[0])
    expect(await renew('bob')).toEqual({ o_outcome: 'handshake_not_party', o_ignored: [] })
    expect(await renew('alice')).toEqual({ o_outcome: 'ok', o_ignored: [] })
    expect(await reg(hs, 'alice', 'bob', 'bob', [fp(5)], true)).toBe('ok')
    expect(await sides(hs)).toEqual({ i: 'alice', a: 'bob' })
  })

  test('a revoke stored by store_capsule removes the row and its reports and closes the id; a refused one changes nothing', async () => {
    const hs = `hs-${randomUUID()}`
    expect(await reg(hs, 'alice', 'bob', 'alice', null, false)).toBe('ok')
    await app.query(`SELECT relay.upsert_health_report($1, 'd', 'alice', 'ok', NULL, NULL)`, [hs])
    const store = (quotaLimit: number | null) =>
      app
        .query(`SELECT relay.store_capsule($1, $2, 'alice', 'bob', NULL, '{}', 7, NULL, $3, $4, $5, 'revoked') AS o`, [
          randomUUID(),
          hs,
          quotaLimit === null ? null : `q-${hs}`,
          quotaLimit === null ? null : '2026-12',
          quotaLimit,
        ])
        .then((r) => r.rows[0].o as string)
    expect(await store(0)).toBe('monthly_quota')
    expect(await sides(hs)).toEqual({ i: 'alice', a: 'bob' })
    expect(await store(null)).toBe('stored')
    expect(await sides(hs)).toBeUndefined()
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.health_report WHERE handshake_id = $1`, [hs])).rows[0].n).toBe(0)
    const closed = await app.query(`SELECT reason FROM relay.handshake_closed WHERE id_hash = relay.closed_key($1)`, [hs])
    expect(closed.rows).toEqual([{ reason: 'revoked' }])
    const again = await app.query(
      `SELECT o_outcome, o_closed_reason FROM relay.register_handshake($1, 'alice', 'bob', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'alice', 'https://iss.invalid', NULL, false, false)`,
      [hs],
    )
    expect(again.rows[0]).toEqual({ o_outcome: 'handshake_closed', o_closed_reason: 'revoked' })
    const log = await withClient(db.admin, (c) =>
      c.query(`SELECT table_name, row_key, rule FROM relay.removal_log WHERE row_key LIKE $1 || '%' ORDER BY seq`, [closedHandshakeKey(hs)]),
    )
    expect(log.rows).toEqual([
      { table_name: 'handshake', row_key: closedHandshakeKey(hs), rule: 'revoked' },
      { table_name: 'health_report', row_key: `${closedHandshakeKey(hs)}/d`, rule: 'handshake_removed' },
    ])
    expect(JSON.stringify(log.rows)).not.toContain(hs)
  })

  test('removal rules: closed invitations after 365 days, closed ids after 730 days, past quota months, orphaned reports, old removal_log; an old unused handshake and a recently closed invitation stay', async () => {
    const closedLong = `hs-${randomUUID()}`
    const closedRecent = `hs-${randomUUID()}`
    const stale = `hs-${randomUUID()}`
    const oldClosed = `hs-${randomUUID()}`
    await withClient(db.owner, async (c) => {
      await c.query(
        `INSERT INTO relay.handshake (handshake_id, initiator_user_id, acceptor_user_id, invitation_expires_at, created_at) VALUES
           ($1, 'alice', $4, now() - interval '366 days', now() - interval '396 days'),
           ($2, 'alice', $4, now() - interval '8 days', now() - interval '38 days'),
           ($3, 'alice', 'bob', NULL, now() - interval '3 years')`,
        [closedLong, closedRecent, stale, fp(3)],
      )
      await c.query(
        `INSERT INTO relay.health_report VALUES ($1, 'd', 'alice', 'ok', NULL, NULL, now()), ($2, 'd', 'alice', 'ok', NULL, NULL, now()),
                                                ('hs-never-registered', 'd', 'alice', 'ok', NULL, NULL, now())`,
        [closedLong, stale],
      )
      await c.query(`INSERT INTO relay.handshake_closed (id_hash, reason, closed_at) VALUES (relay.closed_key($1), 'revoked', now() - interval '731 days')`, [oldClosed])
      await c.query(
        `INSERT INTO relay.monthly_quota VALUES
           ('q', to_char(now() - interval '2 months', 'YYYY-MM'), 3),
           ('q', to_char(now() - interval '1 month', 'YYYY-MM'), 3),
           ('q', to_char(now(), 'YYYY-MM'), 3)`,
      )
      await c.query(`INSERT INTO relay.removal_log (removed_at, table_name, row_key, rule) VALUES (now() - interval '91 days', 'capsule', 'very-old', 'expired')`)
    })
    expect((await app.query(`SELECT relay.remove_closed_invitations() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_old_closed_handshakes() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_past_quota_months() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_orphaned_health_reports() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_old_removal_log() AS n`)).rows[0].n).toBe(1)

    const hs = await app.query(`SELECT handshake_id FROM relay.handshake WHERE handshake_id = ANY ($1::text[])`, [[closedLong, closedRecent, stale]])
    expect(hs.rows.map((r) => r.handshake_id).sort()).toEqual([closedRecent, stale].sort())
    const closed = await app.query(`SELECT reason FROM relay.handshake_closed WHERE id_hash = ANY (ARRAY[relay.closed_key($1), relay.closed_key($2)])`, [closedLong, oldClosed])
    expect(closed.rows).toEqual([{ reason: 'invitation_expired' }])
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.health_report WHERE handshake_id = ANY ($1::text[])`, [[closedLong, 'hs-never-registered']])).rows[0].n).toBe(0)
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.health_report WHERE handshake_id = $1`, [stale])).rows[0].n).toBe(1)
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.monthly_quota WHERE user_id = 'q'`)).rows[0].n).toBe(2)
    const k = closedHandshakeKey(closedLong)
    const log = await withClient(db.admin, (c) =>
      c.query(
        `SELECT table_name, rule FROM relay.removal_log WHERE row_key IN ($1, $1 || '/d', $2, $2 || '/d', $3, 'hs-never-registered/d', 'very-old') ORDER BY seq`,
        [k, stale, closedHandshakeKey(oldClosed)],
      ),
    )
    expect(log.rows).toEqual([
      { table_name: 'handshake', rule: 'invitation_closed_365d' },
      { table_name: 'health_report', rule: 'handshake_removed' },
      { table_name: 'handshake_closed', rule: 'closed_730d' },
      { table_name: 'health_report', rule: 'handshake_gone' },
    ])
  })
})

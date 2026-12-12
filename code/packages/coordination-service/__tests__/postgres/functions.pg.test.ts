/**
 * PostgreSQL: the functions of schema relay, as relay_app. Each allowed transition, and each
 * invariant under many parallel attempts (B3, S6.3). Runs against the test PostgreSQL only.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { pgClientOptions } from '../../src/pgConfig.js'
import { createTestDatabase, pgTestAvailable, withClient, type TestDatabase } from './pgTestDb'

const PARALLEL = 60

describe.skipIf(!pgTestAvailable())('PostgreSQL functions and invariants', () => {
  let db: TestDatabase
  let app: pg.Pool
  beforeAll(async () => {
    db = await createTestDatabase()
    app = new pg.Pool({ ...pgClientOptions(db.app, 'relay-test'), max: 30 })
  }, 60_000)
  afterAll(async () => {
    await app?.end()
    await db?.drop()
  })

  const store = (id: string, recipient: string, maxPending: number | null = null, quota: [string, number] | null = null) =>
    app
      .query(`SELECT relay.store_capsule($1, 'h', 's', $2, NULL, '{"a":1}', 7, $3, $4, $5, $6) AS o`, [
        id,
        recipient,
        maxPending,
        quota ? 's' : null,
        quota ? quota[0] : null,
        quota ? quota[1] : null,
      ])
      .then((r) => r.rows[0].o as string)

  test('a capsule is stored exactly once: the same id twice is refused', async () => {
    const id = randomUUID()
    expect(await store(id, 'r-once')).toBe('stored')
    await expect(store(id, 'r-once')).rejects.toMatchObject({ code: '23505' })
  })

  test(`stored limit under ${PARALLEL} parallel stores: exactly the limit is stored`, async () => {
    const recipient = `r-${randomUUID()}`
    const out = await Promise.all(Array.from({ length: PARALLEL }, () => store(randomUUID(), recipient, 50)))
    expect(out.filter((o) => o === 'stored')).toHaveLength(50)
    expect(out.filter((o) => o === 'recipient_full')).toHaveLength(PARALLEL - 50)
  })

  test(`monthly quota under ${PARALLEL * 2} parallel attempts: exactly the limit is counted, the count never passes it`, async () => {
    const user = `q-${randomUUID()}`
    const out = await Promise.all(
      Array.from({ length: PARALLEL * 2 }, () =>
        app.query(`SELECT relay.consume_monthly_quota($1, '2026-12', 100) AS ok`, [user]).then((r) => r.rows[0].ok as boolean),
      ),
    )
    expect(out.filter(Boolean)).toHaveLength(100)
    const used = await app.query(`SELECT used FROM relay.monthly_quota WHERE user_id = $1`, [user])
    expect(used.rows[0].used).toBe(100)
  })

  test('the monthly quota in store_capsule: refused when used up, nothing stored', async () => {
    const recipient = `r-${randomUUID()}`
    const month = '2031-01'
    expect(await store(randomUUID(), recipient, null, [month, 2])).toBe('stored')
    expect(await store(randomUUID(), recipient, null, [month, 2])).toBe('stored')
    expect(await store(randomUUID(), recipient, null, [month, 2])).toBe('monthly_quota')
    const n = await app.query(`SELECT count(*)::int AS n FROM relay.capsule WHERE recipient_user_id = $1`, [recipient])
    expect(n.rows[0].n).toBe(2)
  })

  test('acknowledged_at is set once and only moves forward; only the recipient acknowledges', async () => {
    const id = randomUUID()
    await store(id, 'r-ack')
    const notMine = await app.query(`SELECT relay.acknowledge_capsules($1::text[], $2::text[]) AS id`, [[id], ['someone-else']])
    expect(notMine.rows).toHaveLength(0)
    const first = await app.query(`SELECT relay.acknowledge_capsules($1::text[], $2::text[]) AS id`, [[id], ['r-ack']])
    expect(first.rows.map((r) => r.id)).toEqual([id])
    const t1 = (await app.query(`SELECT acknowledged_at FROM relay.capsule_state WHERE capsule_id = $1`, [id])).rows[0].acknowledged_at
    await app.query(`SELECT relay.acknowledge_capsules($1::text[], $2::text[])`, [[id], ['r-ack']])
    const t2 = (await app.query(`SELECT acknowledged_at FROM relay.capsule_state WHERE capsule_id = $1`, [id])).rows[0].acknowledged_at
    expect(t1).not.toBeNull()
    expect(t2.getTime()).toBeGreaterThanOrEqual(t1.getTime())
  })

  test('pushed_at only moves forward', async () => {
    const id = randomUUID()
    await store(id, 'r-push')
    await app.query(`SELECT relay.mark_pushed($1)`, [id])
    const t1 = (await app.query(`SELECT pushed_at FROM relay.capsule_state WHERE capsule_id = $1`, [id])).rows[0].pushed_at
    await app.query(`SELECT relay.mark_pushed($1)`, [id])
    const t2 = (await app.query(`SELECT pushed_at FROM relay.capsule_state WHERE capsule_id = $1`, [id])).rows[0].pushed_at
    expect(t2.getTime()).toBeGreaterThanOrEqual(t1.getTime())
  })

  test('removal functions delete only what their rule allows and log every removed row', async () => {
    const keep = randomUUID()
    const expired = randomUUID()
    const acked = randomUUID()
    await store(keep, 'r-rm')
    await store(expired, 'r-rm')
    await store(acked, 'r-rm')
    // Age rows as the owner would see them after time passed (the owner may change rows).
    await withClient(db.owner, async (c) => {
      await c.query(`UPDATE relay.capsule SET received_at = now() - interval '9 days', expires_at = now() - interval '1 day' WHERE id = $1`, [expired])
      await c.query(`UPDATE relay.capsule_state SET acknowledged_at = now() - interval '2 hours' WHERE capsule_id = $1`, [acked])
      // Retention counts from the last use, in whole days (decided: 30 days after last use).
      await c.query(`INSERT INTO relay.handshake (handshake_id, initiator_user_id, acceptor_user_id, created_at, last_used_day) VALUES ('h-old', 'a', 'b', now() - interval '40 days', current_date - 8), ('h-new', 'a', 'b', now() - interval '40 days', current_date)`)
    })
    expect((await app.query(`SELECT relay.remove_expired_capsules() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_acknowledged_capsules() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_stale_handshakes(604800) AS n`)).rows[0].n).toBe(1)
    const left = await app.query(`SELECT id FROM relay.capsule WHERE recipient_user_id = 'r-rm'`)
    expect(left.rows.map((r) => r.id)).toEqual([keep])
    const hs = await app.query(`SELECT handshake_id FROM relay.handshake WHERE handshake_id IN ('h-old', 'h-new')`)
    expect(hs.rows.map((r) => r.handshake_id)).toEqual(['h-new'])
    const log = await withClient(db.admin, (c) =>
      c.query(`SELECT table_name, row_key, rule FROM relay.removal_log WHERE row_key IN ($1, $2, 'h-old') ORDER BY seq`, [expired, acked]),
    )
    expect(log.rows).toEqual([
      { table_name: 'capsule', row_key: expired, rule: 'expired' },
      { table_name: 'capsule', row_key: acked, rule: 'acknowledged_1h' },
      { table_name: 'handshake', row_key: 'h-old', rule: 'unused_for_ttl' },
    ])
  })

  test(`pairing: ${PARALLEL} devices racing for one code — exactly one gets it`, async () => {
    const user = `p-${randomUUID()}`
    const out = await Promise.all(
      Array.from({ length: PARALLEL }, (_, i) =>
        app.query(`SELECT relay.register_pairing_code($1, $2, '424242', 'dev') AS o`, [user, `inst-${i}`]).then((r) => r.rows[0].o as string),
      ),
    )
    expect(out.filter((o) => o === 'inserted')).toHaveLength(1)
    expect(out.filter((o) => o === 'collision')).toHaveLength(PARALLEL - 1)
  })

  test(`pairing: one device registering ${PARALLEL} codes in parallel owns exactly one code afterwards; replaced codes are logged`, async () => {
    const user = `p-${randomUUID()}`
    const codes = Array.from({ length: PARALLEL }, (_, i) => String(100000 + i))
    const out = await Promise.all(
      codes.map((code) =>
        app.query(`SELECT relay.register_pairing_code($1, 'inst-1', $2, 'dev') AS o`, [user, code]).then((r) => r.rows[0].o as string),
      ),
    )
    expect(out.every((o) => o === 'inserted')).toBe(true)
    const rows = await app.query(`SELECT pairing_code FROM relay.pairing_code WHERE user_id = $1`, [user])
    expect(rows.rows).toHaveLength(1)
    const logged = await withClient(db.admin, (c) =>
      c.query(`SELECT count(*)::int AS n FROM relay.removal_log WHERE table_name = 'pairing_code' AND row_key = 'inst-1' AND rule = 'replaced_by_new_code'`),
    )
    expect(logged.rows[0].n).toBeGreaterThanOrEqual(PARALLEL - 1)
  })

  test(`handshake: ${PARALLEL} parallel registrations by one sub under different issuers — exactly one issuer is recorded, it never changes`, async () => {
    const hs = `hs-${randomUUID()}`
    const reg = (iss: string) =>
      app
        .query(
          `SELECT relay.register_handshake($1, 'alice', 'bob', NULL, NULL, NULL, NULL, NULL, NULL, $2, NULL, 'alice', $2, NULL, false) AS o`,
          [hs, iss],
        )
        .then((r) => r.rows[0].o as string)
    const out = await Promise.all(Array.from({ length: PARALLEL }, (_, i) => reg(`https://issuer-${i % 3}.invalid`)))
    const row = await app.query(`SELECT initiator_iss FROM relay.handshake WHERE handshake_id = $1`, [hs])
    const recorded = row.rows[0].initiator_iss as string
    const expectOk = out.map((_, i) => `https://issuer-${i % 3}.invalid` === recorded)
    out.forEach((o, i) => expect(o).toBe(expectOk[i] ? 'ok' : 'issuer_mismatch'))
    expect(await reg('https://issuer-9.invalid')).toBe('issuer_mismatch')
    expect((await app.query(`SELECT initiator_iss FROM relay.handshake WHERE handshake_id = $1`, [hs])).rows[0].initiator_iss).toBe(recorded)
  })

  test('record_backup: the last backup time only moves forward', async () => {
    await withClient(db.role('relay_backup'), async (c) => {
      await c.query(`SELECT relay.record_backup(true, '2026-12-10T00:00:00Z')`)
      await c.query(`SELECT relay.record_backup(true, '2026-12-01T00:00:00Z')`)
    })
    const r = await app.query(`SELECT last_backup_at, backup_repository_configured FROM relay.ops_status`)
    expect(r.rows[0].last_backup_at.toISOString()).toBe('2026-12-10T00:00:00.000Z')
    expect(r.rows[0].backup_repository_configured).toBe(true)
  })
})

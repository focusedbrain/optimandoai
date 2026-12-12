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

  // Delete on acknowledgement: the content goes at the ACK; a stub stays only while the ingest
  // ack is not forwarded.
  const ack = (id: string, recipients: string[]) =>
    app.query(`SELECT relay.acknowledge_capsules($1::text[], $2::text[]) AS id`, [[id], recipients]).then((r) => r.rows.map((x) => x.id))
  const storeFrom = (id: string, recipient: string, body: string) =>
    app.query(`SELECT relay.store_capsule($1, 'h-stub', 's-stub', $2, NULL, $3, 7, NULL, NULL, NULL, NULL)`, [id, recipient, body])
  const capsuleRows = (id: string) =>
    app.query(`SELECT count(*)::int AS n FROM relay.capsule WHERE id = $1`, [id]).then((r) => r.rows[0].n as number)
  const stub = (id: string) => app.query(`SELECT * FROM relay.ingest_ack_route WHERE capsule_id = $1`, [id]).then((r) => r.rows[0])

  test('only the recipient acknowledges; at the ACK the capsule and its content are gone; a stub keeps only the forwarding fields', async () => {
    const id = randomUUID()
    await storeFrom(id, 'r-ack', JSON.stringify({ sender_device_id: ' dev-s ', secret: 'payload' }))
    expect(await ack(id, ['someone-else'])).toEqual([])
    expect(await capsuleRows(id)).toBe(1)
    expect(await ack(id, ['r-ack'])).toEqual([id])
    expect(await capsuleRows(id)).toBe(0)
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.capsule_state WHERE capsule_id = $1`, [id])).rows[0].n).toBe(0)
    const s = await stub(id)
    expect(Object.keys(s).sort()).toEqual(['acknowledged_at', 'capsule_id', 'handshake_id', 'recipient_user_id', 'sender_device_id', 'sender_user_id'])
    expect(s).toMatchObject({ capsule_id: id, handshake_id: 'h-stub', sender_user_id: 's-stub', sender_device_id: 'dev-s', recipient_user_id: 'r-ack' })
    // A second ACK matches nothing.
    expect(await ack(id, ['r-ack'])).toEqual([])
  })

  test('no stub when the ingest ack was forwarded before the ACK', async () => {
    const id = randomUUID()
    await storeFrom(id, 'r-first', '{"a":1}')
    await app.query(`SELECT relay.mark_ingest_ack_forwarded($1)`, [id])
    expect(await ack(id, ['r-first'])).toEqual([id])
    expect(await capsuleRows(id)).toBe(0)
    expect(await stub(id)).toBeUndefined()
  })

  test('the stub goes when the ingest ack is forwarded after the ACK, and at the latest one hour after the ACK', async () => {
    const forwarded = randomUUID()
    const young = randomUUID()
    const old = randomUUID()
    for (const id of [forwarded, young, old]) {
      await storeFrom(id, 'r-late', '{"a":1}')
      expect(await ack(id, ['r-late'])).toEqual([id])
    }
    await app.query(`SELECT relay.mark_ingest_ack_forwarded($1)`, [forwarded])
    expect(await stub(forwarded)).toBeUndefined()
    await withClient(db.owner, (c) =>
      c.query(`UPDATE relay.ingest_ack_route SET acknowledged_at = now() - interval '61 minutes' WHERE capsule_id = $1`, [old]),
    )
    expect((await app.query(`SELECT relay.remove_ingest_ack_routes() AS n`)).rows[0].n).toBe(1)
    expect(await stub(old)).toBeUndefined()
    expect(await stub(young)).toBeDefined()
    const log = await withClient(db.admin, (c) =>
      c.query(`SELECT table_name, row_key, rule FROM relay.removal_log WHERE row_key = ANY ($1::text[]) ORDER BY seq`, [[forwarded, young, old]]),
    )
    expect(log.rows).toEqual([
      { table_name: 'capsule', row_key: forwarded, rule: 'acknowledged' },
      { table_name: 'capsule', row_key: young, rule: 'acknowledged' },
      { table_name: 'capsule', row_key: old, rule: 'acknowledged' },
      { table_name: 'ingest_ack_route', row_key: forwarded, rule: 'ingest_ack_forwarded' },
      { table_name: 'ingest_ack_route', row_key: old, rule: 'acknowledged_1h' },
    ])
  })

  test(`ACK and ingest-ack forwarding racing ${PARALLEL} times: no stub is ever left behind once both ran`, async () => {
    const ids = Array.from({ length: PARALLEL }, () => randomUUID())
    for (const id of ids) await storeFrom(id, 'r-race', '{"a":1}')
    await Promise.all(
      ids.flatMap((id) => [ack(id, ['r-race']), app.query(`SELECT relay.mark_ingest_ack_forwarded($1)`, [id])]),
    )
    const left = await app.query(`SELECT count(*)::int AS n FROM relay.ingest_ack_route WHERE capsule_id = ANY ($1::text[])`, [ids])
    expect(left.rows[0].n).toBe(0)
    expect((await app.query(`SELECT count(*)::int AS n FROM relay.capsule WHERE id = ANY ($1::text[])`, [ids])).rows[0].n).toBe(0)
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
    await store(keep, 'r-rm')
    await store(expired, 'r-rm')
    // Age rows as the owner would see them after time passed (the owner may change rows).
    await withClient(db.owner, async (c) => {
      await c.query(`UPDATE relay.capsule SET received_at = now() - interval '9 days', expires_at = now() - interval '1 day' WHERE id = $1`, [expired])
      // Q7: handshake registrations are not removed by inactivity.
      await c.query(`INSERT INTO relay.handshake (handshake_id, initiator_user_id, acceptor_user_id, created_at) VALUES ('h-old', 'a', 'b', now() - interval '3 years')`)
    })
    expect((await app.query(`SELECT relay.remove_expired_capsules() AS n`)).rows[0].n).toBe(1)
    expect((await app.query(`SELECT relay.remove_ingest_ack_routes() AS n`)).rows[0].n).toBe(0)
    const left = await app.query(`SELECT id FROM relay.capsule WHERE recipient_user_id = 'r-rm'`)
    expect(left.rows.map((r) => r.id)).toEqual([keep])
    const hs = await app.query(`SELECT handshake_id FROM relay.handshake WHERE handshake_id = 'h-old'`)
    expect(hs.rows.map((r) => r.handshake_id)).toEqual(['h-old'])
    const log = await withClient(db.admin, (c) =>
      c.query(`SELECT table_name, row_key, rule FROM relay.removal_log WHERE row_key IN ($1, 'h-old') ORDER BY seq`, [expired]),
    )
    expect(log.rows).toEqual([{ table_name: 'capsule', row_key: expired, rule: 'expired' }])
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
          `SELECT o_outcome AS o FROM relay.register_handshake($1, 'alice', 'bob', NULL, NULL, NULL, NULL, NULL, NULL, $2, NULL, 'alice', $2, NULL, false, false)`,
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

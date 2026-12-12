/**
 * SQLite store: delete on acknowledgement and the ingest-ack stub (the PostgreSQL store has the
 * same tests in postgres/functions.pg.test.ts), and the removal of the day of last use (Q7).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { CoordinationConfig } from '../src/config.js'
import { createStore, type StoreAdapter } from '../src/store.js'
import { openEncryptedRelayDb } from '../src/storageCrypto.js'

function config(dbPath: string, key: Buffer): CoordinationConfig {
  return { db_path: dbPath, db_key: key } as unknown as CoordinationConfig
}

describe('SQLite store: delete on acknowledgement', () => {
  let store: StoreAdapter
  beforeEach(() => {
    store = createStore(config(join(tmpdir(), `coord-ackstub-${randomUUID()}.db`), randomBytes(32)))
    store.init()
  })
  afterEach(() => store.close())

  const put = (id: string, recipient: string, body = '{"a":1}') => store.storeCapsule(id, 'h-stub', 's-stub', recipient, null, body, 7)
  const capsuleRows = (id: string) =>
    (store.getDb().prepare(`SELECT count(*) AS n FROM coordination_capsules WHERE id = ?`).get(id) as { n: number }).n
  const stub = (id: string) =>
    store.getDb().prepare(`SELECT * FROM coordination_ingest_ack_routes WHERE capsule_id = ?`).get(id) as Record<string, unknown> | undefined

  test('only the recipient acknowledges; at the ACK the capsule and its content are gone; a stub keeps only the forwarding fields', () => {
    const id = randomUUID()
    put(id, 'r-ack', JSON.stringify({ sender_device_id: ' dev-s ', secret: 'payload' }))
    expect(store.acknowledgeCapsules([id], 'someone-else')).toBe(0)
    expect(capsuleRows(id)).toBe(1)
    expect(store.acknowledgeCapsules([id], 'r-ack')).toBe(1)
    expect(capsuleRows(id)).toBe(0)
    const s = stub(id)!
    expect(Object.keys(s).sort()).toEqual(['acknowledged_at', 'capsule_id', 'handshake_id', 'recipient_user_id', 'sender_device_id', 'sender_user_id'])
    expect(s).toMatchObject({ capsule_id: id, handshake_id: 'h-stub', sender_user_id: 's-stub', sender_device_id: 'dev-s', recipient_user_id: 'r-ack' })
    expect(store.getCapsuleRelayRoute(id)).toEqual({ handshakeId: 'h-stub', senderUserId: 's-stub', senderDeviceId: 'dev-s', recipientUserId: 'r-ack' })
    expect(store.acknowledgeCapsules([id], 'r-ack')).toBe(0)
  })

  test('no stub when the ingest ack was forwarded before the ACK', () => {
    const id = randomUUID()
    put(id, 'r-first')
    store.markIngestAckForwarded(id)
    expect(store.acknowledgeCapsules([id], 'r-first')).toBe(1)
    expect(capsuleRows(id)).toBe(0)
    expect(stub(id)).toBeUndefined()
    expect(store.getCapsuleRelayRoute(id)).toBeNull()
  })

  test('the stub goes when the ingest ack is forwarded after the ACK, and at the latest one hour after the ACK', () => {
    const forwarded = randomUUID()
    const young = randomUUID()
    const old = randomUUID()
    for (const id of [forwarded, young, old]) {
      put(id, 'r-late')
      expect(store.acknowledgeCapsules([id], 'r-late')).toBe(1)
    }
    store.markIngestAckForwarded(forwarded)
    expect(stub(forwarded)).toBeUndefined()
    const aged = new Date(Date.now() - 61 * 60 * 1000).toISOString()
    store.getDb().prepare(`UPDATE coordination_ingest_ack_routes SET acknowledged_at = ? WHERE capsule_id = ?`).run(aged, old)
    expect(store.cleanupAcknowledged()).toBe(1)
    expect(stub(old)).toBeUndefined()
    expect(stub(young)).toBeDefined()
  })
})

describe('SQLite store: migration of an existing file', () => {
  test('capsules acknowledged under the earlier rule are deleted, and the day of last use is dropped', () => {
    const path = join(tmpdir(), `coord-ackmig-${randomUUID()}.db`)
    const key = randomBytes(32)
    const old = openEncryptedRelayDb(path, key)
    old.exec(`
      CREATE TABLE coordination_capsules (
        id TEXT PRIMARY KEY, handshake_id TEXT NOT NULL, sender_user_id TEXT NOT NULL,
        recipient_user_id TEXT NOT NULL, recipient_device_id TEXT, capsule_json TEXT NOT NULL,
        received_at TEXT NOT NULL, pushed_at TEXT, acknowledged_at TEXT, expires_at TEXT NOT NULL);
      CREATE TABLE coordination_handshake_registry (
        handshake_id TEXT PRIMARY KEY, initiator_user_id TEXT NOT NULL, acceptor_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL, last_used_day TEXT);
      INSERT INTO coordination_capsules VALUES ('acked', 'h', 's', 'r', NULL, '{"x":1}', '2026-12-01', NULL, '2026-12-01', '2099-01-01');
      INSERT INTO coordination_capsules VALUES ('pending', 'h', 's', 'r', NULL, '{"x":1}', '2026-12-01', NULL, NULL, '2099-01-01');
      INSERT INTO coordination_handshake_registry VALUES ('h', 's', 'r', '2026-12-01', '2026-12-01');
    `)
    old.close()
    const store = createStore(config(path, key))
    store.init()
    const ids = (store.getDb().prepare(`SELECT id FROM coordination_capsules ORDER BY id`).all() as Array<{ id: string }>).map((r) => r.id)
    expect(ids).toEqual(['pending'])
    const cols = (store.getDb().prepare(`PRAGMA table_info(coordination_handshake_registry)`).all() as Array<{ name: string }>).map((c) => c.name)
    expect(cols).not.toContain('last_used_day')
    expect(store.getDb().prepare(`SELECT count(*) AS n FROM coordination_handshake_registry`).get()).toEqual({ n: 1 })
    store.close()
  })
})

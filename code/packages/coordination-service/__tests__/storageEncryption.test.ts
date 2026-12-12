/**
 * Relay database encryption at rest (better-sqlite3-multiple-ciphers, SQLCipher v4, raw key).
 *   - start with a key: the database file is encrypted on disk, /health storage_encrypted: true
 *   - start without a key: the relay refuses (config and store)
 *   - a plaintext database present after the migration: the relay refuses and leaves it untouched
 *   - the one-time migration preserves every row of every table, swaps atomically and restores the
 *     backup when verification fails; plaintext backups are removed only from an encrypted relay
 * Run under Electron's Node ABI (the driver's binary): node scripts/vitest-electron.cjs run <file>.
 */

import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createStore } from '../src/store.js'
import { createHealth } from '../src/health.js'
import { loadConfig, type CoordinationConfig } from '../src/config.js'
import { createServer } from '../src/server.js'
import {
  RelayStorageError,
  countRowsPerTable,
  isEncryptedDatabaseFile,
  isPlaintextSqliteFile,
  openEncryptedRelayDb,
  readDbKeyFile,
} from '../src/storageCrypto.js'
import {
  MigrationFailed,
  assertRelayDbEncrypted,
  migrateRelayDbToEncrypted,
  removePlaintextBackups,
} from '../src/dbEncryptionMigration.js'
import { routingKeysForTests, TEST_ROUTING_KEY } from './routingKeysForTests.js'

const require = createRequire(import.meta.url)
const Driver = require('better-sqlite3-multiple-ciphers') as typeof import('better-sqlite3-multiple-ciphers').default

const MARKER = 'relay-capsule-marker-7f3a'

let dir: string
let dbPath: string
let key: Buffer

function config(overrides: Partial<CoordinationConfig> = {}): CoordinationConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    tls_cert_path: null,
    tls_key_path: null,
    oidc_issuer: 'https://auth.wrdesk.com/realms/wrdesk',
    oidc_jwks_url: 'https://auth.wrdesk.com/realms/wrdesk/protocol/openid-connect/certs',
    oidc_audience: null,
    db_path: dbPath,
    db_key: key,
    capsule_retention_days: 7,
    ws_heartbeat_interval: 60_000,
    max_connections: 100,
    session_ttl_seconds: 86_400,
    handshake_ttl_seconds: 604_800,
    routing_keys: routingKeysForTests(),
    ...overrides,
  }
}

/** A relay database written by a running relay: real schema, capsules and registry rows. */
function writeRelayRows(path: string, k: Buffer, capsules = 25): void {
  const store = createStore(config({ db_path: path, db_key: k }))
  store.init()
  for (let i = 0; i < capsules; i++) {
    store.storeCapsule(`cap-${i}`, `hs-${i % 3}`, 'alice', 'bob', i % 2 ? 'dev-b' : null, JSON.stringify({ body: `${MARKER}-${i}` }), 7)
  }
  const db = store.getDb()
  db.prepare(
    `INSERT INTO coordination_handshake_registry (handshake_id, initiator_user_id, acceptor_user_id, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run('hs-0', 'alice', 'bob', new Date().toISOString())
  store.close()
}

/**
 * The plaintext database a relay before this change left behind: same schema and rows, plain
 * SQLite on disk, WAL mode with the last insert still only in the -wal file (as a relay that was
 * killed leaves it). Returns the row counts per table.
 */
function makeLegacyPlaintextDb(path: string): Record<string, number> {
  const src = `${path}.src`
  const tmpKey = randomBytes(32)
  writeRelayRows(src, tmpKey)
  const dec = new Driver(src)
  dec.pragma(`cipher = 'sqlcipher'`)
  dec.pragma('legacy = 4')
  dec.pragma(`key = "x'${tmpKey.toString('hex')}'"`)
  dec.pragma('journal_mode = DELETE')
  dec.pragma(`rekey = ''`) // decrypt: the fixture is the old relay's plain file
  dec.close()
  expect(isPlaintextSqliteFile(src)).toBe(true)

  const plain = new Driver(src)
  plain.pragma('journal_mode = WAL')
  plain.pragma('wal_autocheckpoint = 0')
  plain
    .prepare(
      `INSERT INTO coordination_capsules (id, handshake_id, sender_user_id, recipient_user_id, capsule_json, received_at, expires_at)
       VALUES ('cap-wal', 'hs-0', 'alice', 'bob', ?, '2026-01-01', '2099-01-01')`,
    )
    .run(JSON.stringify({ body: `${MARKER}-wal` }))
  const counts = countRowsPerTable(plain)
  // Snapshot main file + WAL while the frame is not checkpointed, then drop the source.
  copyFileSync(src, path)
  copyFileSync(`${src}-wal`, `${path}-wal`)
  plain.close()
  for (const f of [src, `${src}-wal`, `${src}-shm`]) if (existsSync(f)) unlinkSync(f)
  expect(readFileSync(`${path}-wal`).length).toBeGreaterThan(0)
  return counts
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coord-enc-'))
  dbPath = join(dir, 'coordination.db')
  key = randomBytes(32)
  // loadConfig also needs the routing key file (decision D-A); its own tests are in emailRoute.test.ts.
  // (in its own folder: some tests list the database folder)
  const rk = join(mkdtempSync(join(tmpdir(), 'coord-rk-')), 'routing-keys.json')
  writeFileSync(rk, JSON.stringify({ active: 1, keys: { '1': TEST_ROUTING_KEY.toString('base64') } }), { mode: 0o600 })
  process.env.COORD_ROUTING_KEY_FILE = rk
})

afterEach(() => {
  delete process.env.COORD_DB_KEY_FILE
  delete process.env.COORD_ROUTING_KEY_FILE
})

describe('relay starts with a key: storage encrypted at rest', () => {
  it('the database file is encrypted on disk and /health reports storage_encrypted: true', async () => {
    writeRelayRows(dbPath, key)
    expect(isPlaintextSqliteFile(dbPath)).toBe(false)
    expect(isEncryptedDatabaseFile(dbPath)).toBe(true)
    for (const f of readdirSync(dir)) {
      expect(readFileSync(join(dir, f)).includes(Buffer.from(MARKER)), f).toBe(false)
    }

    const store = createStore(config())
    store.init()
    expect(store.storageEncrypted()).toBe(true)
    expect(store.getPendingCapsules('bob').length).toBeGreaterThan(0)
    const health = createHealth(
      store,
      { checkJwksHealth: async () => true } as any,
      { getConnectedCount: () => 0 } as any,
    )
    const r = await health.check()
    expect(r.payload.storage_encrypted).toBe(true)
    expect(r.statusCode).toBe(200)
    store.close()
    // Derived from the opened database, not from configuration: no open database -> false.
    expect(store.storageEncrypted()).toBe(false)
    expect((await health.check()).statusCode).toBe(503)
  })

  it('the database does not open without its key or with another key', () => {
    writeRelayRows(dbPath, key)
    const plain = new Driver(dbPath)
    expect(() => plain.prepare('SELECT count(*) FROM sqlite_master').get()).toThrow()
    plain.close()
    expect(() => openEncryptedRelayDb(dbPath, randomBytes(32))).toThrow(/WRONG_KEY/)
  })
})

describe('relay refuses to start without a key', () => {
  it('loadConfig refuses when COORD_DB_KEY_FILE is unset, unreadable or not 32 bytes', () => {
    delete process.env.COORD_DB_KEY_FILE
    expect(() => loadConfig()).toThrow(/NO_KEY/)
    process.env.COORD_DB_KEY_FILE = join(dir, 'missing.key')
    expect(() => loadConfig()).toThrow(/NO_KEY/)
    const short = join(dir, 'short.key')
    writeFileSync(short, 'abcd')
    process.env.COORD_DB_KEY_FILE = short
    expect(() => loadConfig()).toThrow(/BAD_KEY/)
  })

  it('loadConfig reads a 64-hex key file and never exposes the key in the serialized config', () => {
    const kf = join(dir, 'db.key')
    writeFileSync(kf, `${key.toString('hex')}\n`)
    process.env.COORD_DB_KEY_FILE = kf
    const cfg = loadConfig()
    expect(Buffer.from(cfg.db_key).equals(key)).toBe(true)
    expect(JSON.stringify(cfg)).not.toContain(key.toString('hex'))
    expect(Object.keys(cfg)).not.toContain('db_key')
    expect(readDbKeyFile(kf).equals(key)).toBe(true)
  })

  it('the store and the server refuse a config without a key; no database file is created', async () => {
    const noKey = config({ db_key: undefined as unknown as Buffer })
    expect(() => createStore(noKey).init()).toThrow(RelayStorageError)
    await expect(createServer(noKey)).rejects.toThrow(/BAD_KEY/)
    expect(existsSync(dbPath)).toBe(false)
  })
})

describe('relay refuses a plaintext database (after the migration, nothing is opened in clear)', () => {
  it('store and server refuse a plain SQLite file and leave it untouched', async () => {
    makeLegacyPlaintextDb(dbPath)
    const before = readFileSync(dbPath)
    expect(() => createStore(config()).init()).toThrow(/PLAINTEXT_FILE/)
    await expect(createServer(config())).rejects.toThrow(/PLAINTEXT_FILE/)
    expect(readFileSync(dbPath).equals(before)).toBe(true)
  })

  it('a plaintext file put back after a completed migration is refused', async () => {
    makeLegacyPlaintextDb(dbPath)
    const r = migrateRelayDbToEncrypted(dbPath, key, { log: () => {} })
    expect(r.result).toBe('migrated')
    // e.g. an old plaintext backup copied over the live file
    copyFileSync((r as any).backupPath, dbPath)
    expect(() => createStore(config()).init()).toThrow(/PLAINTEXT_FILE/)
    expect(() => assertRelayDbEncrypted(dbPath, key)).toThrow(/PLAINTEXT_FILE/)
  })
})

describe('one-time migration of the plaintext database', () => {
  it('preserves every row of every table (WAL frames included), encrypts on disk and is idempotent', () => {
    const before = makeLegacyPlaintextDb(dbPath)
    expect(isPlaintextSqliteFile(dbPath)).toBe(true)
    expect(before.coordination_capsules).toBe(26)
    expect(before.coordination_handshake_registry).toBe(1)

    const lines: string[] = []
    const r = migrateRelayDbToEncrypted(dbPath, key, { log: (l) => lines.push(l) })
    expect(r.result).toBe('migrated')
    if (r.result !== 'migrated') return
    expect(r.tables).toEqual(before)

    // Encrypted on disk, no plaintext row content left in the live files.
    expect(isEncryptedDatabaseFile(dbPath)).toBe(true)
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (existsSync(f)) expect(readFileSync(f).includes(Buffer.from(MARKER)), f).toBe(false)
    }
    // Backup first: the plaintext original, kept until the deploy verified the relay.
    expect(isPlaintextSqliteFile(r.backupPath)).toBe(true)
    expect(readdirSync(dir).filter((f) => f.includes('.encrypting-') || f.includes('.restore-'))).toEqual([])

    // Same counts per table, read back with the key; the relay opens it and serves the rows.
    const db = openEncryptedRelayDb(dbPath, key)
    expect(countRowsPerTable(db)).toEqual(before)
    db.close()
    const store = createStore(config())
    store.init()
    expect(store.storageEncrypted()).toBe(true)
    const pending = store.getPendingCapsules('bob')
    expect(pending.some((c) => c.capsule_json.includes(`${MARKER}-wal`))).toBe(true)
    store.close()

    expect(migrateRelayDbToEncrypted(dbPath, key, { log: () => {} })).toMatchObject({ result: 'already_encrypted', tables: before })
    expect(lines.some((l) => l.includes('result=migrated'))).toBe(true)
    expect(lines.join('\n')).not.toContain(key.toString('hex'))
  })

  it('fresh relay: no database, nothing to migrate', () => {
    expect(migrateRelayDbToEncrypted(dbPath, key, { log: () => {} })).toEqual({ result: 'fresh' })
    expect(existsSync(dbPath)).toBe(false)
  })

  it('verification failure after the swap restores the plaintext original automatically', () => {
    const before = makeLegacyPlaintextDb(dbPath)
    let thrown: unknown
    try {
      migrateRelayDbToEncrypted(dbPath, key, {
        log: () => {},
        afterSwapForTest: (p) => writeFileSync(p, randomBytes(8192)), // corrupt the swapped file
      })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(MigrationFailed)
    expect((thrown as MigrationFailed).originalInPlace).toBe(true)
    expect(isPlaintextSqliteFile(dbPath)).toBe(true)
    const db = new Driver(dbPath, { readonly: true })
    expect(countRowsPerTable(db)).toEqual(before)
    db.close()
    expect(readdirSync(dir).filter((f) => f.includes('.encrypting-') || f.includes('.restore-'))).toEqual([])
  })

  it('an encrypted database with another key is refused and left untouched', () => {
    writeRelayRows(dbPath, key)
    const bytes = readFileSync(dbPath)
    expect(() => migrateRelayDbToEncrypted(dbPath, randomBytes(32), { log: () => {} })).toThrow(/WRONG_KEY/)
    expect(readFileSync(dbPath).equals(bytes)).toBe(true)
  })
})

describe('plaintext backups are removed only after a verified migration', () => {
  it('removes plaintext *.bak-* files and their WAL/SHM, keeps encrypted backups', () => {
    makeLegacyPlaintextDb(dbPath)
    // Backups an earlier deploy left (plaintext), with WAL/SHM companions.
    copyFileSync(dbPath, `${dbPath}.bak-20261201-101010`)
    writeFileSync(`${dbPath}-wal.bak-20261201-101010`, Buffer.from(`wal ${MARKER}`))
    writeFileSync(`${dbPath}-shm.bak-20261201-101010`, Buffer.alloc(32))
    writeFileSync(`${dbPath}-wal.bak-20261130-090909`, Buffer.from('orphan'))

    // Not yet migrated: nothing is removed.
    expect(() => removePlaintextBackups(dbPath, key)).toThrow(/PLAINTEXT_FILE/)
    expect(existsSync(`${dbPath}.bak-20261201-101010`)).toBe(true)

    const r = migrateRelayDbToEncrypted(dbPath, key, { log: () => {} })
    if (r.result !== 'migrated') throw new Error('expected a migration')
    // An encrypted deploy backup taken after the migration.
    copyFileSync(dbPath, `${dbPath}.bak-20261212-120000`)
    // SQLite companions left beside a backup that was once opened (e.g. by hand).
    writeFileSync(`${r.backupPath}-shm`, Buffer.alloc(32))

    const removed = removePlaintextBackups(dbPath, key)
    expect(removed.map((x) => [x.path.slice(dir.length + 1), x.reason]).sort()).toEqual(
      [
        [`coordination.db-shm.bak-20261201-101010`, 'plaintext_companion'],
        [`coordination.db-wal.bak-20261130-090909`, 'orphan_companion'],
        [`coordination.db-wal.bak-20261201-101010`, 'plaintext_companion'],
        [`coordination.db.bak-20261201-101010`, 'plaintext'],
        [r.backupPath.slice(dir.length + 1), 'plaintext'],
        [`${r.backupPath.slice(dir.length + 1)}-shm`, 'plaintext_companion'],
      ].sort(),
    )
    expect(readdirSync(dir).sort()).toEqual(['coordination.db', 'coordination.db.bak-20261212-120000'])
    expect(isEncryptedDatabaseFile(`${dbPath}.bak-20261212-120000`)).toBe(true)
    for (const f of readdirSync(dir)) {
      expect(readFileSync(join(dir, f)).includes(Buffer.from(MARKER)), f).toBe(false)
    }
  })
})

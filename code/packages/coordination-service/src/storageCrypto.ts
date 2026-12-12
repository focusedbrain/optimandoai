/**
 * Coordination Service — encrypted storage at rest.
 *
 * The relay database is opened only through better-sqlite3-multiple-ciphers (SQLite3 Multiple
 * Ciphers), the desktop app's driver, in the same scheme: SQLCipher v4 (`cipher = 'sqlcipher'`,
 * `legacy = 4`) under a raw 256-bit key, no KDF. Fail closed:
 *   - no key, or a key that is not exactly 32 bytes            -> refuse (BAD_KEY / NO_KEY)
 *   - a plain SQLite file at the database path                  -> refuse (PLAINTEXT_FILE)
 *   - a key that does not decrypt the file                      -> refuse (WRONG_KEY)
 *   - the file is plain SQLite after keying                     -> refuse (NOT_ENCRYPTED)
 * There is no plaintext fallback. Converting an existing plaintext database is a separate,
 * one-time step (dbEncryptionMigration.ts), run by scripts/ops/deploy-podman.sh while the relay
 * is stopped.
 *
 * The key is read from a file (COORD_DB_KEY_FILE: a podman secret mounted 0400 for the relay
 * user). It is never logged, never placed in the config object's printable fields and never in
 * an error message.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import Database from 'better-sqlite3-multiple-ciphers'

export type RelayDatabase = Database.Database

export const RELAY_SQLITE_DRIVER = 'better-sqlite3-multiple-ciphers'
const PLAIN_SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1')

export type RelayStorageErrorCode = 'NO_KEY' | 'BAD_KEY' | 'PLAINTEXT_FILE' | 'WRONG_KEY' | 'NOT_ENCRYPTED'

export class RelayStorageError extends Error {
  constructor(
    readonly code: RelayStorageErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'RelayStorageError'
  }
}

/**
 * Read the 32-byte database key from `path`: 64 hex characters (surrounding whitespace ignored).
 * Throws NO_KEY when the file is missing or unreadable, BAD_KEY for anything that is not 32 bytes.
 */
export function readDbKeyFile(path: string | undefined | null): Buffer {
  const p = typeof path === 'string' ? path.trim() : ''
  if (!p) throw new RelayStorageError('NO_KEY', 'COORD_DB_KEY_FILE is not set; the relay database is never opened without a key')
  let text: string
  try {
    text = readFileSync(p, 'utf8').trim()
  } catch (e: any) {
    throw new RelayStorageError('NO_KEY', `database key file cannot be read (${e?.code ?? 'error'}): ${p}`)
  }
  if (!/^[0-9a-fA-F]{64}$/.test(text)) {
    throw new RelayStorageError('BAD_KEY', `database key file must hold exactly 64 hex characters (32 bytes): ${p}`)
  }
  return Buffer.from(text, 'hex')
}

/** True when `path` exists and starts with the plain SQLite magic ("SQLite format 3\0"). */
export function isPlaintextSqliteFile(path: string): boolean {
  if (!existsSync(path)) return false
  if (statSync(path).size < PLAIN_SQLITE_MAGIC.length) return false
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(PLAIN_SQLITE_MAGIC.length)
    readSync(fd, head, 0, head.length, 0)
    return head.equals(PLAIN_SQLITE_MAGIC)
  } finally {
    closeSync(fd)
  }
}

/**
 * True when `path` holds an encrypted database page 1: at least one header's worth of bytes and
 * not the plain SQLite magic. Read from the file on disk, not from configuration.
 */
export function isEncryptedDatabaseFile(path: string): boolean {
  if (!existsSync(path)) return false
  if (statSync(path).size < PLAIN_SQLITE_MAGIC.length) return false
  return !isPlaintextSqliteFile(path)
}

function assertKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new RelayStorageError('BAD_KEY', 'key must be 32 bytes')
}

/** Apply the cipher scheme and the raw key to a fresh handle (before the first read). */
export function applyRelayCipherKey(db: RelayDatabase, key: Uint8Array, pragma: 'key' | 'rekey' = 'key'): void {
  assertKey(key)
  db.pragma(`cipher = 'sqlcipher'`)
  db.pragma('legacy = 4')
  db.pragma(`${pragma} = "x'${Buffer.from(key).toString('hex')}'"`)
}

export interface OpenRelayDbOptions {
  readonly?: boolean
  fileMustExist?: boolean
}

/**
 * Open (or create) the relay database at `path`, encrypted under `key`. Throws RelayStorageError
 * for a bad key, a plain SQLite file, a key that does not decrypt the file, or a file that is not
 * encrypted after opening. The handle is closed on every failure. A new database is written to
 * disk at once (checkpoint), so the file on disk is never empty or plain while the relay runs.
 */
export function openEncryptedRelayDb(path: string, key: Uint8Array, opts: OpenRelayDbOptions = {}): RelayDatabase {
  assertKey(key)
  if (isPlaintextSqliteFile(path)) {
    throw new RelayStorageError(
      'PLAINTEXT_FILE',
      `plain SQLite file at ${path}; refusing to open it (run the one-time encryption migration)`,
    )
  }
  const db = new Database(path, { readonly: !!opts.readonly, fileMustExist: !!opts.fileMustExist })
  try {
    applyRelayCipherKey(db, key)
    try {
      db.prepare('SELECT count(*) FROM sqlite_master').get()
    } catch (e: any) {
      if (e?.code === 'SQLITE_NOTADB') throw new RelayStorageError('WRONG_KEY', `the key does not decrypt ${path}`)
      throw e
    }
    if (!opts.readonly) {
      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
    }
    db.pragma('temp_store = MEMORY')
    db.pragma('mmap_size = 0')
    if (isPlaintextSqliteFile(path)) {
      throw new RelayStorageError('NOT_ENCRYPTED', `file is plain SQLite after keying: ${path}`)
    }
    return db
  } catch (e) {
    try {
      db.close()
    } catch {
      /* already closed */
    }
    throw e
  }
}

/** Every user table of `db` with its row count (sorted by name). */
export function countRowsPerTable(db: RelayDatabase): Record<string, number> {
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all() as Array<{ name: string }>
  const out: Record<string, number> = {}
  for (const { name } of tables) {
    const row = db.prepare(`SELECT count(*) AS c FROM "${name.replace(/"/g, '""')}"`).get() as { c: number }
    out[name] = row.c
  }
  return out
}

/** Open a plain (unencrypted) database with the same driver, for the one-time migration only. */
export function openPlaintextForMigration(path: string, opts: { readonly?: boolean } = {}): RelayDatabase {
  return new Database(path, { readonly: !!opts.readonly, fileMustExist: true })
}

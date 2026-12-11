/**
 * The one SQLite driver of the desktop app: better-sqlite3-multiple-ciphers (SQLite3 Multiple
 * Ciphers), with every database encrypted in the SQLCipher v4 scheme under a raw 256-bit key.
 *
 * Stock better-sqlite3 ignores `PRAGMA key`, so files were plain SQLite before this module. Every
 * desktop database now opens through openEncrypted(), which fails closed:
 *   - a file that is plain SQLite is refused (PLAINTEXT_FILE) — callers set it aside and start
 *     a new encrypted file; there is no automatic conversion (no users, design 5.3 item 6)
 *   - a wrong key is refused at the first read (WRONG_KEY)
 *   - after opening, the first 16 bytes of the file must not be the plain SQLite magic
 *
 * Verified with the shipped binary (12.11.1, SQLite3MC 2.3.5): WAL frames and the -shm file carry
 * no plaintext, and the database header starts with the random salt.
 */
import { closeSync, existsSync, openSync, readSync, renameSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers'

export type SqliteDatabase = BetterSqlite3.Database
type DatabaseConstructor = typeof BetterSqlite3

export const SQLITE_DRIVER = 'better-sqlite3-multiple-ciphers'
const PLAIN_SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1')

const _require = createRequire(import.meta.url)
let _ctor: DatabaseConstructor | null = null

/**
 * Load the driver once. Dev and tests resolve it from node_modules; a packaged app has it in
 * app.asar.unpacked (electron-builder asarUnpack).
 */
export function loadSqlite(): DatabaseConstructor {
  if (_ctor) return _ctor
  const attempts: string[] = []
  const candidates: Array<() => unknown> = [
    () => _require(SQLITE_DRIVER),
    () => {
      const { app } = _require('electron')
      return _require(join(dirname(app.getAppPath()), 'app.asar.unpacked', 'node_modules', SQLITE_DRIVER))
    },
  ]
  for (const load of candidates) {
    try {
      const mod = load() as any
      const ctor = typeof mod === 'function' ? mod : mod?.default
      if (typeof ctor === 'function') {
        _ctor = ctor as DatabaseConstructor
        return _ctor
      }
      attempts.push('module has no Database constructor')
    } catch (e: any) {
      attempts.push(String(e?.message ?? e).split('\n')[0])
    }
  }
  throw new Error(`[SQLITE] ${SQLITE_DRIVER} could not be loaded: ${attempts.join(' | ')}`)
}

export type EncryptedDbErrorCode = 'BAD_KEY' | 'WRONG_KEY' | 'PLAINTEXT_FILE' | 'NOT_ENCRYPTED'

export class EncryptedDbError extends Error {
  constructor(
    readonly code: EncryptedDbErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'EncryptedDbError'
  }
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
 * Rename a database (and its -wal/-shm) to `<path>.<tag>-<timestamp>.bak*`. Returns the new main
 * path. Nothing is converted and nothing is deleted. A "plaintext" copy stays readable plain data
 * on disk, so its warning line carries a notice saying so.
 *   tag "plaintext": a plain SQLite file written before encryption was real
 *   tag "nokey":     an encrypted file whose key file is gone (it can never be opened again)
 */
export function setAsideDb(path: string, tag: 'plaintext' | 'nokey', log: (msg: string) => void = console.warn): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = `${path}.${tag}-${stamp}.bak`
  renameSync(path, target)
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(path + suffix)) renameSync(path + suffix, target + suffix)
  }
  // A plain copy is readable by anyone who can read the folder: say so on the same line.
  const notice =
    tag === 'plaintext' ? ' NOTICE: this copy is NOT encrypted and stays readable on disk until it is deleted.' : ''
  log(`[SQLITE] Database set aside (${tag}, no conversion): ${path} -> ${target}${notice}`)
  return target
}

export function setAsidePlaintextDb(path: string, log?: (msg: string) => void): string {
  return setAsideDb(path, 'plaintext', log)
}

export interface OpenEncryptedOptions {
  readonly?: boolean
  fileMustExist?: boolean
  /** PRAGMA cache_size in KiB (default 8000). */
  cacheSizeKiB?: number
  /** PRAGMA foreign_keys (default true). */
  foreignKeys?: boolean
}

/**
 * Open (or create) `path` encrypted with the 32-byte `key` (SQLCipher v4 scheme, raw key, no KDF).
 * Throws EncryptedDbError for a bad key length, a wrong key, a plaintext file, or a file that
 * is not encrypted after opening. The handle is closed on every failure.
 */
export function openEncrypted(path: string, key: Uint8Array, opts: OpenEncryptedOptions = {}): SqliteDatabase {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new EncryptedDbError('BAD_KEY', 'key must be 32 bytes')
  if (isPlaintextSqliteFile(path)) throw new EncryptedDbError('PLAINTEXT_FILE', `plain SQLite file: ${path}`)
  const Database = loadSqlite()
  const db = new Database(path, { readonly: !!opts.readonly, fileMustExist: !!opts.fileMustExist })
  try {
    db.pragma(`cipher = 'sqlcipher'`)
    db.pragma('legacy = 4')
    db.pragma(`key = "x'${Buffer.from(key).toString('hex')}'"`)
    try {
      db.prepare('SELECT count(*) FROM sqlite_master').get()
    } catch (e: any) {
      if (e?.code === 'SQLITE_NOTADB') throw new EncryptedDbError('WRONG_KEY', `cannot decrypt ${path}`)
      throw e
    }
    if (!opts.readonly) {
      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
    }
    db.pragma(`foreign_keys = ${opts.foreignKeys === false ? 'OFF' : 'ON'}`)
    db.pragma(`cache_size = -${Math.max(1000, Math.floor(opts.cacheSizeKiB ?? 8000))}`)
    db.pragma('temp_store = MEMORY')
    db.pragma('mmap_size = 0')
    if (isPlaintextSqliteFile(path)) throw new EncryptedDbError('NOT_ENCRYPTED', `file is plain SQLite after keying: ${path}`)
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

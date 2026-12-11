/**
 * At-rest encryption of the desktop databases (design step 5): every file written through
 * openEncrypted() is SQLCipher-v4 encrypted, a wrong key or a copied file without its key cannot
 * be opened, and a plain SQLite file is refused and set aside, never converted.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EncryptedDbError, isPlaintextSqliteFile, loadSqlite, openEncrypted, setAsideDb } from '../sqlite'

const KEY = Buffer.alloc(32, 0x11)
const OTHER_KEY = Buffer.alloc(32, 0x22)
const MARKER = 'wr-at-rest-marker-4f1c9a'

let available = true
try {
  const Database = loadSqlite()
  new Database(':memory:').close()
} catch {
  available = false
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wr-sqlite-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e: any) {
    return e instanceof EncryptedDbError ? e.code : `other:${e?.message}`
  }
  return undefined
}

describe.skipIf(!available)('openEncrypted', () => {
  it('writes no plaintext to the database, -wal or -shm file', () => {
    const path = join(dir, 'a.db')
    const db = openEncrypted(path, KEY)
    db.exec('CREATE TABLE t (v TEXT)')
    const ins = db.prepare('INSERT INTO t (v) VALUES (?)')
    for (let i = 0; i < 200; i++) ins.run(`${MARKER}-${i}`)
    // While open: the main file, the WAL and the shared-memory index all exist.
    const files = readdirSync(dir).filter((f) => f.startsWith('a.db'))
    expect(files).toEqual(expect.arrayContaining(['a.db', 'a.db-wal']))
    for (const f of files) {
      const bytes = readFileSync(join(dir, f))
      expect(bytes.includes(Buffer.from(MARKER)), f).toBe(false)
      expect(bytes.includes(Buffer.from('CREATE TABLE')), f).toBe(false)
    }
    expect(isPlaintextSqliteFile(path)).toBe(false)
    db.close()
    const bytes = readFileSync(path)
    expect(bytes.includes(Buffer.from(MARKER))).toBe(false)
    expect(bytes.subarray(0, 16).toString('latin1')).not.toBe('SQLite format 3\0')
  })

  it('reopens with the right key', () => {
    const path = join(dir, 'b.db')
    const db = openEncrypted(path, KEY)
    db.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${MARKER}')`)
    db.close()
    const again = openEncrypted(path, KEY, { readonly: true, fileMustExist: true })
    expect(again.prepare('SELECT v FROM t').get()).toEqual({ v: MARKER })
    again.close()
  })

  it('refuses a wrong key', () => {
    const path = join(dir, 'c.db')
    const db = openEncrypted(path, KEY)
    db.exec('CREATE TABLE t (v TEXT)')
    db.close()
    expect(codeOf(() => openEncrypted(path, OTHER_KEY))).toBe('WRONG_KEY')
  })

  it('a file copied to another place cannot be opened without its key', () => {
    const path = join(dir, 'd.db')
    const db = openEncrypted(path, KEY)
    db.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${MARKER}')`)
    db.close()
    const copy = join(dir, 'stolen.db')
    copyFileSync(path, copy)
    // Stock SQLite (no key) cannot read it either.
    const Database = loadSqlite()
    const raw = new Database(copy, { readonly: true })
    expect(() => raw.prepare('SELECT count(*) FROM sqlite_master').get()).toThrow()
    raw.close()
    expect(codeOf(() => openEncrypted(copy, OTHER_KEY))).toBe('WRONG_KEY')
  })

  it('refuses a plain SQLite file; setAsideDb moves it (and its -wal/-shm) without converting it', () => {
    const path = join(dir, 'e.db')
    const Database = loadSqlite()
    const plain = new Database(path)
    plain.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${MARKER}')`)
    plain.close()
    writeFileSync(`${path}-wal`, '')
    expect(isPlaintextSqliteFile(path)).toBe(true)
    expect(codeOf(() => openEncrypted(path, KEY))).toBe('PLAINTEXT_FILE')

    const lines: string[] = []
    const target = setAsideDb(path, 'plaintext', (m) => lines.push(m))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('Database set aside (plaintext')
    expect(lines[0]).toContain('NOTICE: this copy is NOT encrypted and stays readable on disk until it is deleted.')
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}-wal`)).toBe(false)
    expect(target).toMatch(/e\.db\.plaintext-.*\.bak$/)
    expect(readFileSync(target).includes(Buffer.from(MARKER))).toBe(true)
    expect(existsSync(`${target}-wal`)).toBe(true)

    const fresh = openEncrypted(path, KEY)
    expect(fresh.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 't'").get()).toEqual({ n: 0 })
    fresh.close()
  })

  it('an encrypted file set aside for a missing key gets no plain-data notice', () => {
    const path = join(dir, 'g.db')
    openEncrypted(path, KEY).close()
    const lines: string[] = []
    setAsideDb(path, 'nokey', (m) => lines.push(m))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('Database set aside (nokey')
    expect(lines[0]).not.toContain('NOTICE')
  })

  it('rejects keys that are not 32 bytes', () => {
    expect(codeOf(() => openEncrypted(join(dir, 'f.db'), Buffer.alloc(16)))).toBe('BAD_KEY')
    expect(existsSync(join(dir, 'f.db'))).toBe(false)
  })
})

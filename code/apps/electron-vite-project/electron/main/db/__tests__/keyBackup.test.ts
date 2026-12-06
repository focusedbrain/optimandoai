/**
 * Passphrase-protected export and restore of the database keys (new PC, reinstall).
 * Each machine (OS account) is simulated by its own key root and its own fake safeStorage, so
 * a key file from machine A cannot be unwrapped on machine B, as with DPAPI/Keychain/libsecret.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DbKeyBackupError, _sealForTests, exportDbKeys, listDbKeyNames, restoreDbKeys } from '../keyBackup'
import { parseDbKeysCommand, runDbKeysCommand } from '../keyBackupCli'
import { loadSqlite, openEncrypted } from '../sqlite'
import { _setSafeStorageForTests, createWrappedKey, loadWrappedKey, writeWrappedKey, type SafeStorageLike } from '../wrappedKey'

const PASS = 'correct horse battery staple'
const N = 1 << 14 // fast work factor for tests; production uses 2^17
const LEDGER = 'electron-data/handshake-ledger.0123456789abcdef.key'

/** One simulated OS account: XOR with an account-specific pad plus a tag; other accounts fail to unwrap. */
function machine(id: number): SafeStorageLike {
  const tag = Buffer.from(`acct${id}`)
  const pad = (b: Buffer) => Buffer.from(b.map((x, i) => x ^ ((id * 31 + i) & 0xff)))
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.concat([tag, pad(Buffer.from(s, 'utf8'))]),
    decryptString: (b) => {
      if (!b.subarray(0, tag.length).equals(tag)) throw new Error('not this account')
      return pad(b.subarray(tag.length)).toString('utf8')
    },
    getSelectedStorageBackend: () => 'gnome_libsecret',
  }
}

let base: string
let rootA: string
let rootB: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'wr-keybackup-'))
  rootA = join(base, 'A', '.opengiraffe')
  rootB = join(base, 'B', '.opengiraffe')
  mkdirSync(join(rootA, 'electron-data'), { recursive: true })
  mkdirSync(join(rootB, 'electron-data'), { recursive: true })
})
afterEach(() => {
  _setSafeStorageForTests(null)
  rmSync(base, { recursive: true, force: true })
})

function seedMachineA(): Record<string, Buffer> {
  _setSafeStorageForTests(machine(1))
  const keys: Record<string, Buffer> = {}
  for (const name of ['electron-data/orchestrator.key', LEDGER, 'connect-offers.key']) {
    keys[name] = createWrappedKey(join(rootA, ...name.split('/')))
  }
  writeFileSync(join(rootA, 'electron-data', 'unrelated.key'), 'x') // not a database key name
  return keys
}

function code(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e) {
    return e instanceof DbKeyBackupError ? e.code : `other:${(e as Error).message}`
  }
  return undefined
}

let sqliteAvailable = true
try {
  new (loadSqlite())(':memory:').close()
} catch {
  sqliteAvailable = false
}

describe('database key backup', () => {
  it('lists only database key files', () => {
    seedMachineA()
    expect(listDbKeyNames(rootA)).toEqual([
      'electron-data/handshake-ledger.0123456789abcdef.key',
      'electron-data/orchestrator.key',
      'connect-offers.key',
    ])
  })

  it('the backup file holds no key in the clear', () => {
    const keys = seedMachineA()
    const file = join(base, 'backup.json')
    expect(exportDbKeys(file, PASS, { root: rootA, scryptN: N }).names).toHaveLength(3)
    const text = readFileSync(file, 'utf8')
    for (const k of Object.values(keys)) expect(text.includes(k.toString('hex'))).toBe(false)
    expect(JSON.parse(text)).toMatchObject({ format: 'wr-db-key-backup', v: 1, kdf: { name: 'scrypt', N } })
  })

  it.skipIf(!sqliteAvailable)('new PC: copied database opens after restore, under the other OS account', () => {
    const keys = seedMachineA()
    const orchestratorKey = keys['electron-data/orchestrator.key']
    const dbA = join(rootA, 'electron-data', 'orchestrator.db')
    const db = openEncrypted(dbA, orchestratorKey)
    db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')")
    db.close()
    const file = join(base, 'backup.json')
    exportDbKeys(file, PASS, { root: rootA, scryptN: N })

    // Machine B: the database files and the key files were copied, but B cannot unwrap A's keys.
    copyFileSync(dbA, join(rootB, 'electron-data', 'orchestrator.db'))
    copyFileSync(join(rootA, 'electron-data', 'orchestrator.key'), join(rootB, 'electron-data', 'orchestrator.key'))
    _setSafeStorageForTests(machine(2))
    expect(() => loadWrappedKey(join(rootB, 'electron-data', 'orchestrator.key'))).toThrow(/CORRUPT/)

    const r = restoreDbKeys(file, PASS, { root: rootB })
    expect(r.replaced).toEqual(['electron-data/orchestrator.key'])
    expect(r.created.sort()).toEqual(['connect-offers.key', LEDGER].sort())
    expect(readdirSync(join(rootB, 'electron-data')).some((f) => f.startsWith('orchestrator.key.replaced-'))).toBe(true)

    for (const [name, key] of Object.entries(keys)) {
      expect(loadWrappedKey(join(rootB, ...name.split('/')))?.equals(key), name).toBe(true)
    }
    const restored = loadWrappedKey(join(rootB, 'electron-data', 'orchestrator.key'))!
    const dbB = openEncrypted(join(rootB, 'electron-data', 'orchestrator.db'), restored, { readonly: true })
    expect(dbB.prepare('SELECT v FROM t').get()).toEqual({ v: 'kept' })
    dbB.close()
  })

  it('reinstall on the same machine: restoring again changes nothing', () => {
    seedMachineA()
    const file = join(base, 'backup.json')
    exportDbKeys(file, PASS, { root: rootA, scryptN: N })
    const r = restoreDbKeys(file, PASS, { root: rootA })
    expect(r.unchanged).toHaveLength(3)
    expect(r.created).toEqual([])
    expect(r.replaced).toEqual([])
  })

  it('a wrong passphrase or a changed file restores nothing', () => {
    seedMachineA()
    const file = join(base, 'backup.json')
    exportDbKeys(file, PASS, { root: rootA, scryptN: N })
    _setSafeStorageForTests(machine(2))
    expect(code(() => restoreDbKeys(file, 'wrong passphrase!!', { root: rootB }))).toBe('BAD_PASSPHRASE')
    const o = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...o, created_at: '2000-01-01T00:00:00.000Z' }))
    expect(code(() => restoreDbKeys(file, PASS, { root: rootB }))).toBe('BAD_PASSPHRASE')
    expect(listDbKeyNames(rootB)).toEqual([])
  })

  it('a different readable key is a conflict unless replace is given; nothing is half-restored', () => {
    seedMachineA()
    const file = join(base, 'backup.json')
    exportDbKeys(file, PASS, { root: rootA, scryptN: N })
    _setSafeStorageForTests(machine(2))
    const other = createWrappedKey(join(rootB, 'electron-data', 'orchestrator.key'))
    expect(code(() => restoreDbKeys(file, PASS, { root: rootB }))).toBe('CONFLICT')
    expect(listDbKeyNames(rootB)).toEqual(['electron-data/orchestrator.key'])
    expect(loadWrappedKey(join(rootB, 'electron-data', 'orchestrator.key'))?.equals(other)).toBe(true)

    const r = restoreDbKeys(file, PASS, { root: rootB, replace: true })
    expect(r.replaced).toEqual(['electron-data/orchestrator.key'])
    expect(r.created).toHaveLength(2)
  })

  it('refuses weak passphrases, empty roots, existing output and crafted key names', () => {
    seedMachineA()
    expect(code(() => exportDbKeys(join(base, 'b1.json'), 'short', { root: rootA, scryptN: N }))).toBe('WEAK_PASSPHRASE')
    expect(code(() => exportDbKeys(join(base, 'b2.json'), PASS, { root: join(base, 'empty'), scryptN: N }))).toBe('NO_KEYS')
    writeFileSync(join(base, 'b3.json'), 'keep')
    expect(code(() => exportDbKeys(join(base, 'b3.json'), PASS, { root: rootA, scryptN: N }))).toBe('EXISTS')
    expect(readFileSync(join(base, 'b3.json'), 'utf8')).toBe('keep')

    const crafted = join(base, 'crafted.json')
    writeFileSync(crafted, _sealForTests([{ name: '../../evil.key', key: '00'.repeat(32) }], PASS))
    expect(code(() => restoreDbKeys(crafted, PASS, { root: rootB }))).toBe('BAD_FILE')
    expect(existsSync(join(base, 'evil.key'))).toBe(false)
  })
})

describe('command mode', () => {
  it('parses the flags', () => {
    expect(parseDbKeysCommand(['WRDeskT.exe'])).toBeNull()
    expect(parseDbKeysCommand(['x', '--export-db-keys=/tmp/b.json'])).toMatchObject({ op: 'export', replace: false, passphraseFile: null })
    expect(parseDbKeysCommand(['x', '--restore-db-keys', 'b.json', '--replace', '--passphrase-file=p.txt'])).toMatchObject({
      op: 'restore',
      replace: true,
    })
    expect(() => parseDbKeysCommand(['x', '--export-db-keys'])).toThrow()
    expect(() => parseDbKeysCommand(['x', '--export-db-keys=a', '--restore-db-keys=b'])).toThrow()
  })

  it('exports and restores end to end; the passphrase never reaches the log', async () => {
    seedMachineA()
    const file = join(base, 'cli-backup.json')
    const log = join(base, 'db-keys.log')
    const env: NodeJS.ProcessEnv = { WRDESK_DB_KEYS_PASSPHRASE: PASS }
    const notes: string[] = []
    const exp = parseDbKeysCommand(['x', `--export-db-keys=${file}`])!
    expect(await runDbKeysCommand(exp, { env, root: rootA, scryptN: N, logFile: log, notify: (_ok, t) => void notes.push(t) })).toBe(0)
    expect(env.WRDESK_DB_KEYS_PASSPHRASE).toBeUndefined()

    _setSafeStorageForTests(machine(2))
    const passFile = join(base, 'pass.txt')
    writeFileSync(passFile, PASS + '\n')
    const res = parseDbKeysCommand(['x', '--restore-db-keys', file, `--passphrase-file=${passFile}`])!
    expect(await runDbKeysCommand(res, { env: {}, root: rootB, logFile: log, notify: (_ok, t) => void notes.push(t) })).toBe(0)
    expect(listDbKeyNames(rootB)).toHaveLength(3)

    const noPass = parseDbKeysCommand(['x', '--restore-db-keys', file])!
    expect(await runDbKeysCommand(noPass, { env: {}, root: rootB, logFile: log })).toBe(1) // no passphrase given
    const logText = readFileSync(log, 'utf8')
    expect(logText).toContain('OK Exported 3 database key(s)')
    expect(logText).toContain('FAILED')
    expect(logText.includes(PASS)).toBe(false)
    expect(notes.join('\n').includes(PASS)).toBe(false)
  })

  it('reports a failure without throwing', async () => {
    _setSafeStorageForTests(machine(1))
    writeWrappedKey(join(rootA, 'connect-offers.key'), Buffer.alloc(32, 3))
    const cmd = parseDbKeysCommand(['x', `--export-db-keys=${join(base, 'b.json')}`])!
    const code1 = await runDbKeysCommand(cmd, { env: { WRDESK_DB_KEYS_PASSPHRASE: 'short' }, root: rootA, logFile: null })
    expect(code1).toBe(1)
  })
})

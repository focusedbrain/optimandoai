/**
 * Standard and extra protected vaults (real VaultService, real encrypted SQLite, temp home).
 *
 * Covers: no plain key or plain database on disk, a marker stored in the vault appears in no
 * file, sign-out drops the keys and sign-in reopens without a password, another account cannot
 * open the vault, protected storage unavailable refuses a standard vault, extra protected
 * password / auto-lock / "never", recovery key without the device copy, switching the kind both
 * ways, plain vault files from earlier test builds are refused and left untouched, and no key,
 * password or recovery key in any log line.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  home: '',
  user: null as null | { sub: string; iss: string; wrdesk_user_id: string; email: string },
}))

vi.mock('os', async (importOriginal) => {
  const mod = await importOriginal<typeof import('os')>()
  return { ...mod, homedir: () => state.home }
})

vi.mock('../../../src/auth/session', () => ({
  getCachedUserInfo: () => state.user,
}))

import { _setSafeStorageForTests, type SafeStorageLike } from '../db/wrappedKey'
import { loadSqlite } from '../db/sqlite'
import { VaultService } from './service'
import { VAULT_PLAIN_FILE_MESSAGE, getVaultMetaPath, getVaultPath, registerVault } from './db'
import { CANNOT_OPEN_HERE_MESSAGE, NO_USABLE_DEVICE_KEY_MESSAGE, VAULT_KEY_ERROR, deviceCopyPath, hasUsableDeviceCopy } from './vaultKeys'
import { VAULT_ACCOUNT_ERROR } from './vaultOwnerIdentity'

const ISS = 'https://issuer.example/realms/wr'
const userA = { sub: 'sub-a', iss: ISS, wrdesk_user_id: 'sub-a', email: 'a@example.com' }
const userB = { sub: 'sub-b', iss: ISS, wrdesk_user_id: 'sub-b', email: 'b@example.com' }
const PASSWORD = 'correct horse battery staple 42'
const PASSWORD2 = 'another long passphrase 7'
const MARKER = 'MARKER-7f3a9c1e-vault-plaintext-probe'

/**
 * Reversible stand-in for safeStorage (XOR pad), so a wrapped file is not the hex key. A different
 * `osAccount` stands for another OS account or installation: its blobs look valid but unwrap to
 * garbage, as DPAPI blobs do after a Windows reinstall or a lost protected-storage state.
 */
function fakeSafeStorage(available = true, osAccount = 0): SafeStorageLike {
  const pad = (b: Buffer) => Buffer.from(b.map((x, i) => x ^ (0x5a + osAccount + (i % 7))))
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s: string) => Buffer.concat([Buffer.from('v10'), pad(Buffer.from(s, 'utf8'))]),
    decryptString: (b: Buffer) => {
      if (b.subarray(0, 3).toString() !== 'v10') throw new Error('bad blob')
      return pad(b.subarray(3)).toString('utf8')
    },
    getSelectedStorageBackend: () => 'gnome_libsecret',
  }
}

function dataDir(): string {
  return join(state.home, '.opengiraffe', 'electron-data')
}

function allFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const f of readdirSync(dir)) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) out.push(...allFiles(p))
    else out.push(p)
  }
  return out
}

/** Every encoding a leaked key or string could have on disk. */
function needles(secret: Buffer | string): Buffer[] {
  if (typeof secret === 'string') return [Buffer.from(secret, 'utf8'), Buffer.from(secret, 'utf16le')]
  return [secret, Buffer.from(secret.toString('hex')), Buffer.from(secret.toString('hex').toUpperCase()), Buffer.from(secret.toString('base64'))]
}

function filesContaining(secret: Buffer | string): string[] {
  const hits: string[] = []
  for (const f of allFiles(dataDir())) {
    const content = readFileSync(f)
    if (needles(secret).some((n) => content.includes(n))) hits.push(f)
  }
  return hits
}

function plainDatabases(): string[] {
  const magic = Buffer.from('SQLite format 3\0', 'latin1')
  return allFiles(dataDir()).filter((f) => /\.db$/.test(f) && readFileSync(f).subarray(0, 16).equals(magic))
}

function keysOf(svc: VaultService): { dek: Buffer; vaultKey: Buffer } {
  const s = (svc as any).session
  return { dek: s.vmk, vaultKey: s.kek }
}

async function addMarker(svc: VaultService): Promise<string> {
  const item = await svc.createItem(
    {
      category: 'password',
      title: 'probe',
      fields: [{ key: 'password', value: MARKER, encrypted: true, type: 'password' }],
      domain: 'probe.example',
      favorite: false,
    } as any,
    'pro' as any,
  )
  return item.id
}

async function readMarker(svc: VaultService, id: string): Promise<string | undefined> {
  const item = await svc.getItem(id, 'pro' as any)
  return item.fields.find((f) => f.key === 'password')?.value
}

let logs: string[] = []
const spies: Array<ReturnType<typeof vi.spyOn>> = []

beforeAll(() => {
  for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    const orig = console[level].bind(console)
    spies.push(
      vi.spyOn(console, level).mockImplementation((...args: any[]) => {
        logs.push(args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a) } catch { return String(a) } })())).join(' '))
        void orig
      }),
    )
  }
})
afterAll(() => {
  for (const s of spies) s.mockRestore()
})

beforeEach(() => {
  state.home = join(tmpdir(), `wr-vault-kinds-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(state.home, { recursive: true })
  state.user = { ...userA }
  _setSafeStorageForTests(fakeSafeStorage(true))
  logs = []
})
afterEach(() => {
  vi.useRealTimers()
  _setSafeStorageForTests(null)
  rmSync(state.home, { recursive: true, force: true })
})

describe('standard vault', () => {
  it('keeps no plain key and no plain database on disk; the marker is in no file', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    const { dek, vaultKey } = keysOf(svc)
    const rawDek = Buffer.from(dek)
    const rawVaultKey = Buffer.from(vaultKey)
    await addMarker(svc)

    // While open (WAL present) and after closing.
    for (const phase of ['open', 'closed']) {
      if (phase === 'closed') svc.lock()
      expect(filesContaining(rawDek), `data key on disk (${phase})`).toEqual([])
      expect(filesContaining(rawVaultKey), `vault key on disk (${phase})`).toEqual([])
      expect(filesContaining(MARKER), `marker on disk (${phase})`).toEqual([])
      expect(plainDatabases(), `plain database (${phase})`).toEqual([])
    }
    expect(existsSync(deviceCopyPath(id, { owner_sub: userA.sub, owner_iss: userA.iss }))).toBe(true)
    expect(svc.getVaultKind(id)).toBe('standard')

    // Positive control: the scan does find a plain copy of the marker and of a key.
    writeFileSync(join(dataDir(), 'control.txt'), `${MARKER} ${rawVaultKey.toString('hex')}`)
    expect(filesContaining(MARKER)).toHaveLength(1)
    expect(filesContaining(rawVaultKey)).toHaveLength(1)
  })

  it('sign-out drops the keys and closes the DB; sign-in opens it again without a password', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    const itemId = await addMarker(svc)
    const { dek, vaultKey } = keysOf(svc)
    const db = (svc as any).db

    svc.lock() // the sign-out teardown calls this
    expect(svc.getStatus().isUnlocked).toBe(false)
    expect((svc as any).session).toBeNull()
    expect((svc as any).db).toBeNull()
    expect(db.open).toBe(false)
    expect(dek.every((b) => b === 0)).toBe(true)
    expect(vaultKey.every((b) => b === 0)).toBe(true)

    state.user = null
    expect(await svc.openStandardAtSignIn('test-signed-out')).toBeNull()

    state.user = { ...userA }
    expect(await svc.openStandardAtSignIn('test-sign-in')).toBe(id)
    expect(svc.getStatus().isUnlocked).toBe(true)
    expect(await readMarker(svc, itemId)).toBe(MARKER)
    svc.lock()
  })

  it('has no auto-lock timer', async () => {
    const svc = new VaultService()
    await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    svc.updateSettings({ autoLockMinutes: 1 })
    vi.advanceTimersByTime(10 * 60 * 60 * 1000)
    expect(svc.getStatus().isUnlocked).toBe(true)
    svc.lock()
  })

  it('another account on the same device cannot open it', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    svc.lock()

    state.user = { ...userB }
    await expect(svc.openStandard(id)).rejects.toMatchObject({ code: VAULT_ACCOUNT_ERROR.MISMATCH_UNLOCK })
    expect(await svc.openStandardAtSignIn('test-other-account')).toBeNull()
    expect(svc.getStatus().availableVaults?.some((v) => v.id === id)).toBe(false)
    // B has no device copy under its own account name either.
    expect(existsSync(deviceCopyPath(id, { owner_sub: userB.sub, owner_iss: userB.iss }))).toBe(false)
    expect(svc.getStatus().isUnlocked).toBe(false)
  })

  it('is refused when the OS offers no real protected storage', async () => {
    _setSafeStorageForTests(fakeSafeStorage(false))
    const svc = new VaultService()
    expect(svc.getStatus().deviceProtectionAvailable).toBe(false)
    await expect(svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')).rejects.toMatchObject({
      code: VAULT_KEY_ERROR.NO_PROTECTED_STORAGE,
    })
    expect(allFiles(dataDir()).filter((f) => /vault_.*\.(db|devkey|json)$/.test(f))).toEqual([])
    // Extra protected still works without protected storage.
    await svc.createVault(PASSWORD, 'Pw', undefined, 'passphrase', 'extra_protected')
    expect(svc.getStatus().isUnlocked).toBe(true)
    svc.lock()
  })

  it('opens with the recovery key when the device copy is absent, and restores the device copy', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    const itemId = await addMarker(svc)
    const recovery = await svc.createRecoveryKey()
    expect(recovery).toMatch(/^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/)
    expect(filesContaining(recovery)).toEqual([])
    expect(filesContaining(recovery.replace(/-/g, ''))).toEqual([])
    svc.lock()

    const devPath = deviceCopyPath(id, { owner_sub: userA.sub, owner_iss: userA.iss })
    rmSync(devPath)
    await expect(svc.openStandard(id)).rejects.toMatchObject({ code: VAULT_KEY_ERROR.DEVICE_COPY_MISSING })
    expect(svc.getStatus().availableVaults?.find((v) => v.id === id)?.needs_recovery_key).toBe(true)

    const wrong = recovery.replace(/^.{4}/, recovery.startsWith('AAAA') ? 'BBBB' : 'AAAA')
    await expect(svc.unlockWithRecoveryKey(wrong, id)).rejects.toMatchObject({ code: VAULT_KEY_ERROR.WRONG_RECOVERY_KEY })

    await svc.unlockWithRecoveryKey(recovery.toLowerCase().replace(/-/g, ' '), id)
    expect(await readMarker(svc, itemId)).toBe(MARKER)
    expect(existsSync(devPath)).toBe(true)
    svc.lock()
    await svc.openStandard(id)
    expect(svc.getStatus().isUnlocked).toBe(true)
    svc.lock()
  })
})

describe('standard vault: device key file present but unusable on this device', () => {
  const account = { owner_sub: userA.sub, owner_iss: userA.iss }

  it('with a recovery copy: offers the recovery key, then replaces the unusable device key file', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    const itemId = await addMarker(svc)
    const recovery = await svc.createRecoveryKey()
    svc.lock()

    const devPath = deviceCopyPath(id, account)
    const before = readFileSync(devPath)
    _setSafeStorageForTests(fakeSafeStorage(true, 1)) // same files, another OS account
    expect(existsSync(devPath)).toBe(true)
    expect(hasUsableDeviceCopy(id, account)).toBe(false)

    const row = svc.getStatus().availableVaults?.find((v) => v.id === id)
    expect(row?.needs_recovery_key).toBe(true)
    expect(row?.has_recovery_key).toBe(true)

    const err: any = await svc.openStandard(id).catch((e) => e)
    expect(err.code).toBe(VAULT_KEY_ERROR.DEVICE_COPY_MISSING)
    expect(err.message).toBe(NO_USABLE_DEVICE_KEY_MESSAGE)
    expect(err.message).not.toMatch(/CORRUPT|unwrap|devkey|[\\/]/)
    expect(await svc.openStandardAtSignIn('test-unusable-copy')).toBeNull()

    await svc.unlockWithRecoveryKey(recovery, id)
    expect(await readMarker(svc, itemId)).toBe(MARKER)
    const after = readFileSync(devPath)
    expect(after.equals(before)).toBe(false)
    expect(hasUsableDeviceCopy(id, account)).toBe(true)
    expect(svc.getStatus().availableVaults?.find((v) => v.id === id)?.needs_recovery_key).toBe(false)
    svc.lock()

    await svc.openStandard(id)
    expect(await readMarker(svc, itemId)).toBe(MARKER)
    svc.lock()
  })

  it('without a recovery copy: says it cannot be opened on this device and leaves the file alone', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    svc.lock()

    const devPath = deviceCopyPath(id, account)
    const before = readFileSync(devPath)
    _setSafeStorageForTests(fakeSafeStorage(true, 1))

    const row = svc.getStatus().availableVaults?.find((v) => v.id === id)
    expect(row?.needs_recovery_key).toBe(true)
    expect(row?.has_recovery_key).toBe(false)

    const err: any = await svc.openStandard(id).catch((e) => e)
    expect(err.code).toBe(VAULT_KEY_ERROR.CANNOT_OPEN_HERE)
    expect(err.message).toBe(CANNOT_OPEN_HERE_MESSAGE)
    await expect(svc.unlockWithRecoveryKey('AAAA-'.repeat(12) + 'AAAA', id)).rejects.toMatchObject({
      code: VAULT_KEY_ERROR.NO_RECOVERY_COPY,
    })
    expect(readFileSync(devPath).equals(before)).toBe(true)
    expect(svc.getStatus().isUnlocked).toBe(false)
  })

  it('a missing device key without a recovery copy gives the same sentence', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    svc.lock()
    rmSync(deviceCopyPath(id, account))
    await expect(svc.openStandard(id)).rejects.toMatchObject({
      code: VAULT_KEY_ERROR.CANNOT_OPEN_HERE,
      message: CANNOT_OPEN_HERE_MESSAGE,
    })
  })
})

describe('extra protected vault', () => {
  it('refuses a wrong password and opens with the right one', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(PASSWORD, 'Pw', undefined, 'passphrase', 'extra_protected')
    const itemId = await addMarker(svc)
    svc.lock()
    await expect(svc.unlock('wrong password here', id)).rejects.toThrow(/Incorrect password/)
    expect(svc.getStatus().isUnlocked).toBe(false)
    await expect(svc.openStandard(id)).rejects.toMatchObject({ code: VAULT_KEY_ERROR.NEEDS_PASSWORD })
    await svc.unlock(PASSWORD, id)
    expect(await readMarker(svc, itemId)).toBe(MARKER)
    expect(filesContaining(MARKER)).toEqual([])
    expect(filesContaining(PASSWORD)).toEqual([])
    expect(plainDatabases()).toEqual([])
    // Not opened at sign-in: the account's last vault is extra protected.
    svc.lock()
    expect(await svc.openStandardAtSignIn('test')).toBeNull()
  })

  it('locks automatically after the set time, and never with 0', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(PASSWORD, 'Pw', undefined, 'passphrase', 'extra_protected')
    expect(svc.getStatus().autoLockMinutes).toBe(30) // default kept

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    svc.updateSettings({ autoLockMinutes: 5 })
    vi.advanceTimersByTime(4 * 60 * 1000)
    expect(svc.getStatus().isUnlocked).toBe(true)
    vi.advanceTimersByTime(61 * 1000)
    expect(svc.getStatus().isUnlocked).toBe(false)
    vi.useRealTimers()

    await svc.unlock(PASSWORD, id)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    svc.updateSettings({ autoLockMinutes: 0 })
    vi.advanceTimersByTime(48 * 60 * 60 * 1000)
    expect(svc.getStatus().isUnlocked).toBe(true)
    svc.lock()
  })
})

describe('switching the kind (records are not re-encrypted)', () => {
  it('standard -> extra protected -> standard; the other way of opening stops working each time', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    const itemId = await addMarker(svc)
    await svc.createRecoveryKey()
    const ciphertextBefore = (svc as any).db.prepare('SELECT ciphertext FROM vault_items WHERE id = ?').get(itemId).ciphertext
    const devPath = deviceCopyPath(id, { owner_sub: userA.sub, owner_iss: userA.iss })

    // Standard -> extra protected
    await svc.changeVaultKind('extra_protected', { newPassword: PASSWORD })
    expect(existsSync(devPath)).toBe(false)
    const meta1 = JSON.parse(readFileSync(getVaultMetaPath(id), 'utf8'))
    expect(meta1.vault_kind).toBe('extra_protected')
    expect(meta1.recovery).toBeUndefined()
    svc.lock()
    await expect(svc.openStandard(id)).rejects.toMatchObject({ code: VAULT_KEY_ERROR.NEEDS_PASSWORD })
    await svc.unlock(PASSWORD, id)
    expect(await readMarker(svc, itemId)).toBe(MARKER)
    const ciphertextMid = (svc as any).db.prepare('SELECT ciphertext FROM vault_items WHERE id = ?').get(itemId).ciphertext
    expect(Buffer.compare(Buffer.from(ciphertextMid), Buffer.from(ciphertextBefore))).toBe(0)

    // Extra protected -> standard: the current password is checked once
    await expect(svc.changeVaultKind('standard', { currentPassword: 'not the password' })).rejects.toMatchObject({
      code: VAULT_KEY_ERROR.WRONG_PASSWORD,
    })
    await svc.changeVaultKind('standard', { currentPassword: PASSWORD })
    expect(existsSync(devPath)).toBe(true)
    const meta2 = JSON.parse(readFileSync(getVaultMetaPath(id), 'utf8'))
    expect(meta2.vault_kind).toBe('standard')
    expect(meta2.password).toBeUndefined()
    expect(meta2.owner_sub).toBe(userA.sub)
    svc.lock()
    await expect(svc.unlock(PASSWORD, id)).rejects.toMatchObject({ code: VAULT_KEY_ERROR.STANDARD_NEEDS_NO_PASSWORD })
    await svc.openStandard(id)
    expect(await readMarker(svc, itemId)).toBe(MARKER)
    const ciphertextAfter = (svc as any).db.prepare('SELECT ciphertext FROM vault_items WHERE id = ?').get(itemId).ciphertext
    expect(Buffer.compare(Buffer.from(ciphertextAfter), Buffer.from(ciphertextBefore))).toBe(0)
    svc.lock()

    expect(filesContaining(MARKER)).toEqual([])
    expect(filesContaining(PASSWORD)).toEqual([])
    expect(plainDatabases()).toEqual([])
  })

  it('a key-format-1 password vault switches to standard without touching its records', async () => {
    const svc = new VaultService()
    // Build a format-1 vault the way earlier builds did: password-derived key wraps the data key.
    const { PassphraseUnlockProvider } = await import('./unlockProvider')
    const { generateRandomKey, DEFAULT_KDF_PARAMS } = await import('./crypto')
    const { createVaultDB } = await import('./db')
    const id = 'vault_1700000000000_abcdef01'
    const dek = generateRandomKey()
    const enrollment = await new PassphraseUnlockProvider().enroll(PASSWORD2, dek, DEFAULT_KDF_PARAMS)
    const db = await createVaultDB(Buffer.from(dek), id)
    db.close()
    const owner = {
      owner_wrdesk_user_id: userA.wrdesk_user_id, owner_sub: userA.sub, owner_iss: userA.iss, owner_email: userA.email,
      owner_claimed_at: new Date().toISOString(), vault_schema_version: 1,
    }
    writeFileSync(getVaultMetaPath(id), JSON.stringify({
      salt: enrollment.salt.toString('base64'), wrappedDEK: enrollment.wrappedDEK.toString('base64'),
      kdfParams: DEFAULT_KDF_PARAMS, ...owner,
    }))
    registerVault(id, 'Old', owner as any)

    await svc.unlock(PASSWORD2, id)
    const itemId = await addMarker(svc)
    await svc.changeVaultKind('standard', { currentPassword: PASSWORD2 })
    svc.lock()
    await expect(svc.unlock(PASSWORD2, id)).rejects.toMatchObject({ code: VAULT_KEY_ERROR.STANDARD_NEEDS_NO_PASSWORD })
    await svc.openStandard(id)
    expect(await readMarker(svc, itemId)).toBe(MARKER)
    svc.lock()
  })
})

describe('plain vault files from earlier test builds', () => {
  it('are refused with one sentence and left untouched', async () => {
    const svc = new VaultService()
    const id = 'vault_1600000000000_0badf00d'
    const path = getVaultPath(id)
    const Database = loadSqlite()
    const plain = new Database(path)
    plain.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${MARKER}')`)
    plain.close()
    writeFileSync(getVaultMetaPath(id), JSON.stringify({
      salt: Buffer.alloc(32).toString('base64'), wrappedDEK: Buffer.alloc(60).toString('base64'),
      kdfParams: { memoryCost: 16384, timeCost: 8, parallelism: 1 },
      owner_wrdesk_user_id: userA.sub, owner_sub: userA.sub, owner_iss: userA.iss, owner_email: userA.email,
    }))
    const before = createHash('sha256').update(readFileSync(path)).digest('hex')
    const filesBefore = readdirSync(dataDir()).sort()

    await expect(svc.unlock(PASSWORD, id)).rejects.toThrow(VAULT_PLAIN_FILE_MESSAGE)
    await expect(svc.openStandard(id)).rejects.toThrow(VAULT_PLAIN_FILE_MESSAGE)

    expect(createHash('sha256').update(readFileSync(path)).digest('hex')).toBe(before)
    expect(readdirSync(dataDir()).sort()).toEqual(filesBefore)
    expect(svc.getStatus().availableVaults?.find((v) => v.id === id)?.plain_file).toBe(true)
    // Positive control: the plain-database scan detects this file.
    expect(plainDatabases()).toContain(path)
  })
})

describe('logs', () => {
  it('never contain a key, password or recovery key', async () => {
    const svc = new VaultService()
    const id = await svc.createVault(null, 'Mine', undefined, 'passphrase', 'standard')
    const { dek, vaultKey } = keysOf(svc)
    const secrets = [dek.toString('hex'), vaultKey.toString('hex'), dek.toString('base64'), vaultKey.toString('base64')]
    const recovery = await svc.createRecoveryKey()
    await svc.changeVaultKind('extra_protected', { newPassword: PASSWORD })
    svc.lock()
    await svc.unlock(PASSWORD, id).catch(() => undefined)
    await svc.unlock('wrong password here', id).catch(() => undefined)
    await svc.changeVaultKind('standard', { currentPassword: PASSWORD }).catch(() => undefined)
    svc.lock()
    const all = logs.join('\n')
    expect(all.length).toBeGreaterThan(0)
    for (const s of [...secrets, PASSWORD, 'wrong password here', recovery, recovery.replace(/-/g, '')]) {
      expect(all.includes(s), 'secret in log').toBe(false)
    }
  })
})

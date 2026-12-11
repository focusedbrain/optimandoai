/**
 * Stored e-mail credentials fail closed: nothing is written in plain form without the OS protected
 * storage, and no stored value is used unless it decrypts (no plain passthrough on read).
 * Marker strings only — no real secrets.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MARK = {
  password: 'MARKER-imap-pw-41c7',
  token: 'ya29.MARKER-token-9d2e',
  secret: 'MARKER-client-secret-77aa',
}

const secure = { available: true }
// Reversible fake of the OS protected storage: prefix 'v10' + XOR, so ciphertext never contains a marker.
const xor = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a))
function electronMock(userData: string) {
  return {
    app: {
      getPath: (name: string) => (name === 'userData' ? userData : path.join(userData, name)),
      isPackaged: false,
    },
    safeStorage: {
      isEncryptionAvailable: () => secure.available,
      encryptString: (s: string) => Buffer.concat([Buffer.from('v10'), xor(Buffer.from(s, 'utf8'))]),
      decryptString: (b: Buffer) => {
        if (b.subarray(0, 3).toString() !== 'v10') throw new Error('not protected-storage ciphertext')
        return xor(b.subarray(3)).toString('utf8')
      },
    },
    BrowserWindow: class {},
    shell: {},
  }
}

function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (fs.readFileSync(p).includes(Buffer.from(needle))) hits.push(path.relative(dir, p))
    }
  }
  walk(dir)
  return hits
}

let tmp: string
let userData: string

beforeEach(() => {
  vi.resetModules()
  secure.available = true
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-fail-closed-'))
  userData = path.join(tmp, 'userData')
  fs.mkdirSync(userData, { recursive: true })
  vi.doMock('electron', () => electronMock(userData))
})

afterEach(() => {
  vi.doUnmock('electron')
  vi.resetModules()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('secure-storage', () => {
  it('refuses to encrypt or decrypt without protected storage, with one sentence', async () => {
    const ss = await import('../secure-storage')
    const sealed = ss.encryptValue(MARK.password)
    secure.available = false
    expect(() => ss.encryptValue(MARK.password)).toThrow(ss.SecureStorageUnavailableError)
    expect(() => ss.encryptValue(MARK.password)).toThrow(ss.SECURE_STORAGE_UNAVAILABLE_MESSAGE)
    // Before: returned the stored value as-is. Now: refused.
    expect(() => ss.decryptValue(sealed)).toThrow(ss.SecureStorageUnavailableError)
    expect(() => ss.decryptValue(MARK.token)).toThrow(ss.SecureStorageUnavailableError)
    expect(ss.SECURE_STORAGE_UNAVAILABLE_MESSAGE.split('. ').length).toBe(1)
  })

  it('never returns an unprotected or undecryptable stored value as-is', async () => {
    const ss = await import('../secure-storage')
    expect(ss.decryptValue(ss.encryptValue(MARK.password))).toBe(MARK.password) // positive control
    for (const plain of [MARK.token, 'eyJhbGciOi.MARKER.sig', 'MARKERplainvalue_without_dots_1234']) {
      expect(() => ss.decryptValue(plain)).toThrow(ss.StoredCredentialUnusableError)
    }
    expect(() =>
      ss.decryptOAuthTokens({ accessToken: MARK.token, refreshToken: MARK.token, expiresAt: 1, _encrypted: false }),
    ).toThrow(ss.StoredCredentialUnusableError)
  })
})

describe('OAuth client credentials (credentials.ts)', () => {
  it('saving without protected storage fails and writes nothing', async () => {
    secure.available = false
    const cred = await import('../credentials')
    const r = await cred.saveCredentials('outlook', { clientId: 'cid', clientSecret: MARK.secret } as any, false)
    expect(r.ok).toBe(false)
    expect(filesContaining(userData, MARK.secret)).toEqual([])
    expect(fs.readdirSync(userData)).toEqual([])
  })

  it('plain files from older builds are neither read nor changed', async () => {
    const legacy = {
      'outlook-oauth-config.json': JSON.stringify({ clientId: 'cid', clientSecret: MARK.secret }),
      'email-oauth-config.json': JSON.stringify({ clientId: 'cid', clientSecret: MARK.secret }),
      'zoho-oauth-config.json': JSON.stringify({ clientId: 'cid', clientSecret: MARK.secret }),
      'gmail-credentials.enc': JSON.stringify({ clientId: 'cid', clientSecret: MARK.secret }), // backup without _e
    }
    for (const [n, c] of Object.entries(legacy)) fs.writeFileSync(path.join(userData, n), c)
    const cred = await import('../credentials')
    expect(await cred.getCredentialsForOAuth('outlook')).toBeNull()
    expect(await cred.getCredentialsForOAuth('gmail')).toBeNull()
    expect(await cred.getCredentialsForOAuth('zoho')).toBeNull()
    for (const [n, c] of Object.entries(legacy)) expect(fs.readFileSync(path.join(userData, n), 'utf8')).toBe(c)

    // Positive control: a protected save is read back.
    const r = await cred.saveCredentials('outlook', { clientId: 'cid2', clientSecret: MARK.secret } as any, false)
    expect(r.ok).toBe(true)
    expect((await cred.getCredentialsForOAuth('outlook'))?.clientId).toBe('cid2')
    expect(filesContaining(userData, MARK.secret).sort()).toEqual(Object.keys(legacy).sort()) // only the old plain files
  })
})

describe('MailGuard Gmail API credentials', () => {
  it('are stored protected, refused without protected storage, and a plain file is not loaded', async () => {
    const api = await import('../../../mailguard/gmail-api')
    api.importCredentials({ clientId: 'cid', clientSecret: MARK.secret, tokens: { accessToken: MARK.token } as any })
    api.saveCredentialsToDisk()
    const file = path.join(userData, 'gmail-api-credentials.json')
    expect(filesContaining(userData, MARK.secret)).toEqual([])
    expect(filesContaining(userData, MARK.token)).toEqual([])
    api.importCredentials({ clientId: '', clientSecret: '', tokens: null })
    expect(api.loadCredentialsFromDisk()).toBe(true) // positive control
    expect(api.getOAuthCredentials().clientSecret).toBe(MARK.secret)

    fs.rmSync(file)
    secure.available = false
    expect(() => api.saveCredentialsToDisk()).toThrow("E-mail credentials need the operating system's protected storage")
    expect(fs.existsSync(file)).toBe(false)

    secure.available = true
    fs.writeFileSync(file, JSON.stringify({ clientId: 'cid', clientSecret: MARK.secret, tokens: null }))
    api.importCredentials({ clientId: '', clientSecret: '', tokens: null })
    expect(api.loadCredentialsFromDisk()).toBe(false)
    expect(api.getOAuthCredentials().clientSecret).toBe('')
    expect(fs.readFileSync(file, 'utf8')).toContain(MARK.secret) // left untouched
  })
})

describe('account store (gateway)', () => {
  function writeAccounts(imap: Record<string, unknown>) {
    const accounts = [
      {
        id: 'acc-imap',
        email: 'a@example.invalid',
        displayName: 'A',
        provider: 'imap',
        authType: 'password',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
        imap: { host: 'imap.example.invalid', port: 993, security: 'ssl', username: 'a', ...imap },
        folders: { monitored: ['INBOX'], inbox: 'INBOX' },
      },
    ]
    fs.writeFileSync(path.join(userData, 'email-accounts.json'), JSON.stringify({ accounts }))
  }

  it('an IMAP password stored without protection is refused, not used', async () => {
    writeAccounts({ password: MARK.password, _encrypted: false })
    const { emailGateway } = await import('../gateway')
    const [acc] = await emailGateway.listAccounts()
    expect(acc.status).toBe('error')
    expect(acc.lastError).toContain('stored without protection')
  })

  it('a protected IMAP password still loads (positive control)', async () => {
    const ss = await import('../secure-storage')
    writeAccounts({ password: ss.encryptValue(MARK.password), _encrypted: true })
    vi.resetModules()
    const { emailGateway } = await import('../gateway')
    const [acc] = await emailGateway.listAccounts()
    expect(acc.status).toBe('active')
  })

  it('without protected storage a stored password is refused, not passed through', async () => {
    const ss = await import('../secure-storage')
    writeAccounts({ password: ss.encryptValue(MARK.password), _encrypted: true })
    secure.available = false
    vi.resetModules()
    const { emailGateway } = await import('../gateway')
    const [acc] = await emailGateway.listAccounts()
    expect(acc.status).toBe('error')
  })
})

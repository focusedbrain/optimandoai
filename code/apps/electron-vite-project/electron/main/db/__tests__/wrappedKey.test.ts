/**
 * OS-wrapped database keys: fail closed when secure storage cannot protect them (including the
 * Linux basic_text backend), round trip otherwise, never overwrite silently.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  SecureStorageUnavailableError,
  WrappedKeyError,
  _setSafeStorageForTests,
  assertSecureStorageUsable,
  createWrappedKey,
  loadWrappedKey,
  writeWrappedKey,
  type SafeStorageLike,
} from '../wrappedKey'

/** Reversible stand-in for safeStorage: XOR with a fixed pad, so the file is not the hex key. */
function fakeSafeStorage(opts: { available?: boolean; backend?: string } = {}): SafeStorageLike {
  const pad = (b: Buffer) => Buffer.from(b.map((x, i) => x ^ (0x5a + (i % 7))))
  return {
    isEncryptionAvailable: () => opts.available ?? true,
    encryptString: (s: string) => Buffer.concat([Buffer.from('v10'), pad(Buffer.from(s, 'utf8'))]),
    decryptString: (b: Buffer) => {
      if (b.subarray(0, 3).toString() !== 'v10') throw new Error('bad blob')
      return pad(b.subarray(3)).toString('utf8')
    },
    getSelectedStorageBackend: () => opts.backend ?? 'gnome_libsecret',
  }
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wr-wrapped-'))
  _setSafeStorageForTests(fakeSafeStorage())
})
afterEach(() => {
  _setSafeStorageForTests(null)
  rmSync(dir, { recursive: true, force: true })
})

describe('assertSecureStorageUsable', () => {
  it('fails closed when safeStorage is unavailable', () => {
    _setSafeStorageForTests(fakeSafeStorage({ available: false }))
    expect(() => assertSecureStorageUsable('win32')).toThrow(SecureStorageUnavailableError)
  })

  it('fails closed on the Linux basic_text and unknown backends', () => {
    for (const backend of ['basic_text', 'unknown']) {
      _setSafeStorageForTests(fakeSafeStorage({ backend }))
      expect(() => assertSecureStorageUsable('linux')).toThrow(SecureStorageUnavailableError)
    }
  })

  it('accepts a Linux keyring backend and other platforms', () => {
    _setSafeStorageForTests(fakeSafeStorage({ backend: 'kwallet5' }))
    expect(() => assertSecureStorageUsable('linux')).not.toThrow()
    expect(() => assertSecureStorageUsable('darwin')).not.toThrow()
  })

  it('creates no key file when secure storage is unavailable', () => {
    _setSafeStorageForTests(fakeSafeStorage({ available: false }))
    const path = join(dir, 'db.key')
    expect(() => createWrappedKey(path)).toThrow(SecureStorageUnavailableError)
    expect(existsSync(path)).toBe(false)
  })
})

describe('wrapped key files', () => {
  it('round trip: create, then load the same 32 bytes; the file is not the plain hex', () => {
    const path = join(dir, 'db.key')
    const key = createWrappedKey(path)
    expect(key.length).toBe(32)
    expect(readFileSync(path).includes(Buffer.from(key.toString('hex')))).toBe(false)
    expect(loadWrappedKey(path)?.equals(key)).toBe(true)
  })

  it('returns null for a missing file', () => {
    expect(loadWrappedKey(join(dir, 'none.key'))).toBeNull()
  })

  it('refuses to overwrite unless asked to', () => {
    const path = join(dir, 'db.key')
    createWrappedKey(path)
    expect(() => writeWrappedKey(path, Buffer.alloc(32, 1))).toThrow(WrappedKeyError)
    writeWrappedKey(path, Buffer.alloc(32, 1), { replace: true })
    expect(loadWrappedKey(path)?.equals(Buffer.alloc(32, 1))).toBe(true)
  })

  it('a file this OS account cannot unwrap is CORRUPT, not a fresh key', () => {
    const path = join(dir, 'db.key')
    writeFileSync(path, Buffer.from('not-a-safeStorage-blob'))
    expect(() => loadWrappedKey(path)).toThrow(/CORRUPT/)
  })
})

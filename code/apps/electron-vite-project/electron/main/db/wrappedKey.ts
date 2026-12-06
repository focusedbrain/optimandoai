/**
 * Database keys wrapped by the OS (Electron safeStorage: DPAPI on Windows, Keychain on macOS,
 * libsecret/KWallet on Linux). A key file holds safeStorage.encryptString(<64 hex chars>), the
 * format orchestrator.key already uses.
 *
 * Fail closed: when safeStorage cannot really protect the key, no key is created or unwrapped.
 * On Linux that includes the `basic_text` backend (no keyring; Chromium's fixed-password
 * obfuscation) and `unknown`.
 */
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'

const _require = createRequire(import.meta.url)

/** Minimal safeStorage surface, injectable for tests. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
  getSelectedStorageBackend?(): string
}

let _override: SafeStorageLike | null = null

/** Tests only: replace Electron's safeStorage (pass null to restore). */
export function _setSafeStorageForTests(s: SafeStorageLike | null): void {
  _override = s
}

function safeStorage(): SafeStorageLike {
  if (_override) return _override
  return _require('electron').safeStorage as SafeStorageLike
}

export class SecureStorageUnavailableError extends Error {
  readonly code = 'SECURE_STORAGE_UNAVAILABLE' as const
  constructor(detail: string) {
    super(`OS secure storage cannot protect database keys (${detail}). Refusing to continue without it.`)
    this.name = 'SecureStorageUnavailableError'
  }
}

/** Throws SecureStorageUnavailableError unless safeStorage really protects secrets here. */
export function assertSecureStorageUsable(platform: NodeJS.Platform = process.platform): void {
  const s = safeStorage()
  if (!s.isEncryptionAvailable()) throw new SecureStorageUnavailableError('safeStorage unavailable')
  if (platform === 'linux') {
    const backend = typeof s.getSelectedStorageBackend === 'function' ? s.getSelectedStorageBackend() : 'unknown'
    if (backend === 'basic_text' || backend === 'unknown') {
      throw new SecureStorageUnavailableError(`Linux backend "${backend}" has no keyring`)
    }
  }
}

export class WrappedKeyError extends Error {
  constructor(
    readonly code: 'CORRUPT' | 'EXISTS',
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'WrappedKeyError'
  }
}

/** Unwrap the key in `path`; null when the file does not exist. */
export function loadWrappedKey(path: string): Buffer | null {
  if (!existsSync(path)) return null
  assertSecureStorageUsable()
  let hex: string
  try {
    hex = safeStorage().decryptString(readFileSync(path))
  } catch {
    throw new WrappedKeyError('CORRUPT', `key file cannot be unwrapped by this OS account: ${path}`)
  }
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new WrappedKeyError('CORRUPT', `key file has an unexpected format: ${path}`)
  return Buffer.from(hex, 'hex')
}

/** Write `key` wrapped to `path` atomically (temp file, fsync, rename). Refuses to overwrite unless `replace`. */
export function writeWrappedKey(path: string, key: Uint8Array, opts: { replace?: boolean } = {}): void {
  if (key.length !== 32) throw new Error('database key must be 32 bytes')
  if (!opts.replace && existsSync(path)) throw new WrappedKeyError('EXISTS', `key file already exists: ${path}`)
  assertSecureStorageUsable()
  const wrapped = safeStorage().encryptString(Buffer.from(key).toString('hex'))
  const tmp = `${path}.tmp-${process.pid}`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeSync(fd, wrapped)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmp, path)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw e
  }
}

/** Generate a new random key, persist it wrapped at `path` (must not exist), and return it. */
export function createWrappedKey(path: string): Buffer {
  const key = randomBytes(32)
  writeWrappedKey(path, key)
  return key
}

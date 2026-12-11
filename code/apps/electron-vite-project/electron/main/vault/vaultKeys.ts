/**
 * Vault keys: two kinds of vault, one key structure.
 *
 * Every vault has a DATA KEY (the SQLCipher key of vault_<id>.db) and a VAULT KEY (32 random
 * bytes). The vault key wraps the data key (AES-256-GCM) and seals the records (envelope v2, see
 * envelope.ts). The vault key itself is kept only in wrapped copies:
 *
 *   - device copy    "Standard" vaults. Wrapped by the operating system's protected storage
 *                    (Electron safeStorage: DPAPI on Windows, Keychain on macOS, libsecret/KWallet
 *                    on Linux) for the current OS user. One file per account and vault:
 *                    vault_<id>.<account>.devkey, where <account> is a hash of issuer and subject.
 *   - password copy  "Extra protected" vaults. Wrapped by a key derived from the vault password
 *                    (scrypt, DEFAULT_KDF_PARAMS). Stored in the vault's meta file.
 *   - recovery copy  Optional. Wrapped by a key derived (HKDF-SHA256) from a 256-bit recovery key
 *                    that is shown once and never stored. Stored in the vault's meta file.
 *
 * The vault key is never derived from the sign-in token, the e-mail address or the account id,
 * never sent anywhere and never written in plain form.
 *
 * Key format 1 (vaults created before this module): there is no separate vault key; the key
 * derived from the password IS the vault key and wraps the data key without AAD. Those vaults
 * still unlock with their password. Switching their kind writes format 2 around the same vault
 * key, so no record is re-encrypted.
 *
 * ACCOUNT BINDING IS AN OWNER CHECK IN CODE, NOT CRYPTOGRAPHY. The OS protects the device copy
 * for the OS user, not for the WR Desk account. Another account signed in under the same OS user
 * is refused by the owner check (vaultOwnerMatchesSession) and finds no device copy under its own
 * account name, but nothing cryptographic stops a program running as that OS user from
 * unwrapping the copy. The same holds for the handshake ledger key. Do not present this as
 * protection against other people who use the same OS user: that is what "Extra protected" is for.
 */
import { createHash, hkdfSync, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { assertSecureStorageUsable, loadWrappedKey, SecureStorageUnavailableError, WrappedKeyError, writeWrappedKey } from '../db/wrappedKey'
import { deriveKEK, DEFAULT_KDF_PARAMS, unwrapDEK, wrapDEK, zeroize, type KDFParams } from './crypto'
import { getVaultPath } from './db'

export type VaultKind = 'standard' | 'extra_protected'

export const VAULT_KEY_FORMAT = 2

/** Account identity used to name the device copy (issuer and subject). */
export interface VaultKeyAccount {
  owner_sub: string
  owner_iss: string
}

export interface PasswordCopy {
  salt: string
  kdfParams: KDFParams
  wrappedVaultKey: string
}

export interface RecoveryCopy {
  salt: string
  wrappedVaultKey: string
  created_at: string
}

/** Error codes the UI can act on. Messages are one plain sentence. */
export const VAULT_KEY_ERROR = {
  NO_PROTECTED_STORAGE: 'ERR_VAULT_NO_PROTECTED_STORAGE',
  DEVICE_COPY_MISSING: 'ERR_VAULT_DEVICE_COPY_MISSING',
  CANNOT_OPEN_HERE: 'ERR_VAULT_CANNOT_OPEN_HERE',
  STANDARD_NEEDS_NO_PASSWORD: 'ERR_VAULT_STANDARD_NO_PASSWORD',
  NEEDS_PASSWORD: 'ERR_VAULT_NEEDS_PASSWORD',
  WRONG_PASSWORD: 'ERR_VAULT_WRONG_PASSWORD',
  WRONG_RECOVERY_KEY: 'ERR_VAULT_WRONG_RECOVERY_KEY',
  NO_RECOVERY_COPY: 'ERR_VAULT_NO_RECOVERY_COPY',
  NOT_SIGNED_IN: 'ERR_VAULT_NOT_SIGNED_IN',
} as const

export const NO_PROTECTED_STORAGE_MESSAGE =
  'This computer offers no protected key storage, so only an extra protected vault can be created here.'

export function vaultKeyError(code: (typeof VAULT_KEY_ERROR)[keyof typeof VAULT_KEY_ERROR], message: string): Error {
  const e = new Error(message)
  ;(e as any).code = code
  return e
}

// ── Protected storage ─────────────────────────────────────────────────────────

/** True when the OS can really protect a device copy here (fails closed, see wrappedKey.ts). */
export function deviceProtectionAvailable(): boolean {
  try {
    assertSecureStorageUsable()
    return true
  } catch {
    return false
  }
}

// ── Device copy ───────────────────────────────────────────────────────────────

/** Account part of the device copy's file name: hash of issuer and subject (no identifiers on disk). */
export function accountTag(account: VaultKeyAccount): string {
  return createHash('sha256')
    .update(`wr-vault-device-key|${account.owner_iss.trim()}|${account.owner_sub.trim()}`)
    .digest('hex')
    .slice(0, 16)
}

function vaultFileStem(vaultId: string): string {
  return basename(getVaultPath(vaultId)).replace(/\.db$/, '')
}

export function deviceCopyPath(vaultId: string, account: VaultKeyAccount): string {
  return join(dirname(getVaultPath(vaultId)), `${vaultFileStem(vaultId)}.${accountTag(account)}.devkey`)
}

export function hasDeviceCopy(vaultId: string, account: VaultKeyAccount): boolean {
  return existsSync(deviceCopyPath(vaultId, account))
}

/** Write (or replace) the device copy for this account. Throws when protected storage is unusable. */
export function writeDeviceCopy(vaultId: string, account: VaultKeyAccount, vaultKey: Buffer): void {
  try {
    writeWrappedKey(deviceCopyPath(vaultId, account), vaultKey, { replace: true })
  } catch (e) {
    if (e instanceof SecureStorageUnavailableError) {
      throw vaultKeyError(VAULT_KEY_ERROR.NO_PROTECTED_STORAGE, NO_PROTECTED_STORAGE_MESSAGE)
    }
    throw e
  }
}

/** Shown when a standard vault has no usable device copy but has a recovery copy. */
export const NO_USABLE_DEVICE_KEY_MESSAGE =
  'This vault has no usable key on this device for this account; open it with its recovery key.'
/** Shown when a standard vault has no usable device copy and no recovery copy. */
export const CANNOT_OPEN_HERE_MESSAGE = 'This vault cannot be opened on this device any more.'

/**
 * The vault key from this account's device copy, or null when there is none or when the file
 * exists but this OS account cannot unwrap it (another computer, a reinstalled OS, or a lost
 * protected-storage state). An unusable copy is treated exactly like a missing one; the file is
 * left in place and replaced by the next writeDeviceCopy (e.g. after opening with the recovery key).
 */
export function readDeviceCopy(vaultId: string, account: VaultKeyAccount): Buffer | null {
  try {
    return loadWrappedKey(deviceCopyPath(vaultId, account))
  } catch (e) {
    if (e instanceof SecureStorageUnavailableError) {
      throw vaultKeyError(VAULT_KEY_ERROR.NO_PROTECTED_STORAGE, NO_PROTECTED_STORAGE_MESSAGE)
    }
    if (e instanceof WrappedKeyError && e.code === 'CORRUPT') {
      console.warn('[VAULT] Device key file of vault', vaultId, 'cannot be used by this OS account; treated as missing')
      return null
    }
    throw e
  }
}

/** True when this account has a device copy that this OS account can unwrap. Never throws. */
export function hasUsableDeviceCopy(vaultId: string, account: VaultKeyAccount): boolean {
  try {
    const key = loadWrappedKey(deviceCopyPath(vaultId, account))
    if (!key) return false
    zeroize(key)
    return true
  } catch {
    return false
  }
}

/** Remove every device copy of a vault (all accounts). */
export function removeDeviceCopies(vaultId: string): number {
  const dir = dirname(getVaultPath(vaultId))
  const prefix = `${vaultFileStem(vaultId)}.`
  let removed = 0
  if (!existsSync(dir)) return 0
  for (const f of readdirSync(dir)) {
    if (f.startsWith(prefix) && f.endsWith('.devkey') && /^[0-9a-f]{16}$/.test(f.slice(prefix.length, -'.devkey'.length))) {
      unlinkSync(join(dir, f))
      removed++
    }
  }
  return removed
}

// ── AAD ───────────────────────────────────────────────────────────────────────

function aad(vaultId: string, what: 'data-key' | 'password-copy' | 'recovery-copy'): Buffer {
  return Buffer.from(`wr-vault-key-v2|${what}|${vaultId}`, 'utf8')
}

// ── Data key ──────────────────────────────────────────────────────────────────

export async function wrapDataKey(dataKey: Buffer, vaultKey: Buffer, vaultId: string): Promise<string> {
  return (await wrapDEK(dataKey, vaultKey, aad(vaultId, 'data-key'))).toString('base64')
}

export async function unwrapDataKey(wrapped: string, vaultKey: Buffer, vaultId: string): Promise<Buffer> {
  return unwrapDEK(Buffer.from(wrapped, 'base64'), vaultKey, aad(vaultId, 'data-key'))
}

// ── Password copy ─────────────────────────────────────────────────────────────

export async function makePasswordCopy(vaultKey: Buffer, password: string, vaultId: string): Promise<PasswordCopy> {
  if (typeof password !== 'string' || password.length === 0) {
    throw vaultKeyError(VAULT_KEY_ERROR.NEEDS_PASSWORD, 'A password is required for an extra protected vault.')
  }
  const salt = randomBytes(32)
  const kdfParams = { ...DEFAULT_KDF_PARAMS }
  const pwKey = await deriveKEK(password, salt, kdfParams)
  try {
    const wrapped = await wrapDEK(vaultKey, pwKey, aad(vaultId, 'password-copy'))
    return { salt: salt.toString('base64'), kdfParams, wrappedVaultKey: wrapped.toString('base64') }
  } finally {
    zeroize(pwKey)
  }
}

export async function openPasswordCopy(copy: PasswordCopy, password: string, vaultId: string): Promise<Buffer> {
  const pwKey = await deriveKEK(password, Buffer.from(copy.salt, 'base64'), copy.kdfParams)
  try {
    return await unwrapDEK(Buffer.from(copy.wrappedVaultKey, 'base64'), pwKey, aad(vaultId, 'password-copy'))
  } catch {
    throw vaultKeyError(VAULT_KEY_ERROR.WRONG_PASSWORD, 'Incorrect password')
  } finally {
    zeroize(pwKey)
  }
}

// ── Recovery key ──────────────────────────────────────────────────────────────

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

function unbase32(s: string): Buffer | null {
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of s) {
    const i = B32.indexOf(ch)
    if (i < 0) return null
    value = (value << 5) | i
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** A new recovery key: 256 random bits, shown as 13 groups of 4 characters. */
export function generateRecoveryKey(): { raw: Buffer; display: string } {
  const raw = randomBytes(32)
  const display = base32(raw).match(/.{1,4}/g)!.join('-')
  return { raw, display }
}

/** Parse what the user typed (case, spaces and dashes do not matter). Null when malformed. */
export function parseRecoveryKey(input: string): Buffer | null {
  if (typeof input !== 'string') return null
  const clean = input.toUpperCase().replace(/[\s-]/g, '').replace(/0/g, 'O').replace(/1/g, 'I').replace(/8/g, 'B')
  if (clean.length !== 52) return null
  const raw = unbase32(clean)
  return raw && raw.length === 32 ? raw : null
}

function recoveryWrappingKey(raw: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', raw, salt, Buffer.from('wr-vault-recovery-key-v1'), 32))
}

export async function makeRecoveryCopy(vaultKey: Buffer, recoveryRaw: Buffer, vaultId: string): Promise<RecoveryCopy> {
  const salt = randomBytes(32)
  const k = recoveryWrappingKey(recoveryRaw, salt)
  try {
    const wrapped = await wrapDEK(vaultKey, k, aad(vaultId, 'recovery-copy'))
    return { salt: salt.toString('base64'), wrappedVaultKey: wrapped.toString('base64'), created_at: new Date().toISOString() }
  } finally {
    zeroize(k)
  }
}

export async function openRecoveryCopy(copy: RecoveryCopy, recoveryInput: string, vaultId: string): Promise<Buffer> {
  const raw = parseRecoveryKey(recoveryInput)
  if (!raw) throw vaultKeyError(VAULT_KEY_ERROR.WRONG_RECOVERY_KEY, 'This recovery key is not valid.')
  const k = recoveryWrappingKey(raw, Buffer.from(copy.salt, 'base64'))
  zeroize(raw)
  try {
    return await unwrapDEK(Buffer.from(copy.wrappedVaultKey, 'base64'), k, aad(vaultId, 'recovery-copy'))
  } catch {
    throw vaultKeyError(VAULT_KEY_ERROR.WRONG_RECOVERY_KEY, 'This recovery key does not open this vault.')
  } finally {
    zeroize(k)
  }
}

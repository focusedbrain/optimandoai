/**
 * Passphrase-protected backup of the database keys, for a new PC or a reinstall.
 *
 * The database keys are wrapped by the OS account (safeStorage, see wrappedKey.ts), so key files
 * copied to another PC or another OS installation cannot be unwrapped there. This module exports
 * the unwrapped keys into one file sealed under a passphrase, and restores them on the target
 * machine, where they are wrapped again by that machine's OS account.
 *
 * Covered keys (relative to ~/.opengiraffe):
 *   electron-data/orchestrator.key                 orchestrator DB, wrc-security DB, device-key column key
 *   electron-data/handshake-ledger.<account>.key   handshake ledger, one per account
 *   connect-offers.key                             connect-offer staging DB
 * Not covered (see vault/vaultKeys.ts and email/attachmentBlobCrypto.ts):
 *   - Vaults. An extra protected vault opens with its password wherever its files are copied. A
 *     standard vault's device key (vault_<id>.<account>.devkey) is wrapped by the OS account and is
 *     not exported here, so on another PC or after an OS reset it opens only with its recovery key;
 *     without a recovery key it cannot be opened there.
 *   - Inbox attachment keys (wrapped per file by the OS account, stored in inbox_attachments):
 *     restored databases open, but their attachments stay unreadable.
 *   - E-mail credentials (email-accounts.json, wrapped by the OS account): accounts must be
 *     connected again.
 *
 * File format (JSON, "wr-db-key-backup" version 1):
 *   { format, v, created_at, kdf: { name: "scrypt", N, r, p, salt }, aead: "AES-256-GCM", nonce, ciphertext }
 *   key   = scrypt(passphrase NFC, salt, N, r, p) -> 32 bytes
 *   AAD   = UTF-8 of JSON.stringify([format, v, created_at, "scrypt", N, r, p, salt, aead])
 *   plain = JSON { keys: [{ name, key: <64 hex> }] }; ciphertext = AES-256-GCM(plain) || tag
 * Every header field is bound by the AAD, so a changed header fails like a wrong passphrase.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { WrappedKeyError, assertSecureStorageUsable, loadWrappedKey, writeWrappedKey } from './wrappedKey'

export const DB_KEY_BACKUP_FORMAT = 'wr-db-key-backup'
export const DB_KEY_BACKUP_VERSION = 1
export const MIN_PASSPHRASE_LENGTH = 12
/** Production work factor: N = 2^17, r = 8 (128 MiB, about half a second). */
export const DEFAULT_SCRYPT_N = 1 << 17
const SCRYPT_R = 8
const SCRYPT_P = 1
const MIN_SCRYPT_N = 1 << 14
const MAX_SCRYPT_N = 1 << 20
const AEAD = 'AES-256-GCM'

/** Names a backup may contain; anything else is refused on export and on restore. */
const KEY_NAME_RE = /^(?:electron-data\/orchestrator\.key|electron-data\/handshake-ledger\.[0-9a-f]{16}\.key|connect-offers\.key)$/

export type DbKeyBackupErrorCode = 'WEAK_PASSPHRASE' | 'NO_KEYS' | 'BAD_FILE' | 'BAD_PASSPHRASE' | 'CONFLICT' | 'EXISTS'

export class DbKeyBackupError extends Error {
  constructor(
    readonly code: DbKeyBackupErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'DbKeyBackupError'
  }
}

/** ~/.opengiraffe, the directory every key name is relative to. */
export function defaultKeyRoot(): string {
  return join(homedir(), '.opengiraffe')
}

function b64u(b: Uint8Array): string {
  return Buffer.from(b).toString('base64url')
}

function unb64u(s: unknown, field: string): Buffer {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new DbKeyBackupError('BAD_FILE', `${field} is not base64url`)
  return Buffer.from(s, 'base64url')
}

function checkPassphrase(passphrase: string): string {
  if (typeof passphrase !== 'string' || [...passphrase.normalize('NFC')].length < MIN_PASSPHRASE_LENGTH) {
    throw new DbKeyBackupError('WEAK_PASSPHRASE', `passphrase must have at least ${MIN_PASSPHRASE_LENGTH} characters`)
  }
  return passphrase.normalize('NFC')
}

function deriveKey(passphrase: string, salt: Buffer, N: number, r: number, p: number): Buffer {
  return scryptSync(passphrase, salt, 32, { N, r, p, maxmem: 256 * 1024 * 1024 })
}

interface BackupHeader {
  format: string
  v: number
  created_at: string
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  aead: string
}

function aadOf(h: BackupHeader): Buffer {
  return Buffer.from(JSON.stringify([h.format, h.v, h.created_at, h.kdf.name, h.kdf.N, h.kdf.r, h.kdf.p, h.kdf.salt, h.aead]), 'utf8')
}

interface KeyRecord {
  name: string
  key: string
}

function seal(records: KeyRecord[], passphrase: string, N: number): string {
  const pass = checkPassphrase(passphrase)
  const salt = randomBytes(16)
  const header: BackupHeader = {
    format: DB_KEY_BACKUP_FORMAT,
    v: DB_KEY_BACKUP_VERSION,
    created_at: new Date().toISOString(),
    kdf: { name: 'scrypt', N, r: SCRYPT_R, p: SCRYPT_P, salt: b64u(salt) },
    aead: AEAD,
  }
  const key = deriveKey(pass, salt, N, SCRYPT_R, SCRYPT_P)
  const nonce = randomBytes(12)
  const plain = Buffer.from(JSON.stringify({ keys: records }), 'utf8')
  try {
    const c = createCipheriv('aes-256-gcm', key, nonce)
    c.setAAD(aadOf(header))
    const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()])
    return JSON.stringify({ ...header, nonce: b64u(nonce), ciphertext: b64u(ct) }, null, 2) + '\n'
  } finally {
    key.fill(0)
    plain.fill(0)
  }
}

function open(text: string, passphrase: string): KeyRecord[] {
  const pass = checkPassphrase(passphrase)
  let o: any
  try {
    o = JSON.parse(text)
  } catch {
    throw new DbKeyBackupError('BAD_FILE', 'not a JSON file')
  }
  if (o?.format !== DB_KEY_BACKUP_FORMAT || o?.v !== DB_KEY_BACKUP_VERSION) {
    throw new DbKeyBackupError('BAD_FILE', 'not a WR Desk database key backup (version 1)')
  }
  const k = o.kdf
  if (k?.name !== 'scrypt' || !Number.isInteger(k.N) || k.N < MIN_SCRYPT_N || k.N > MAX_SCRYPT_N || (k.N & (k.N - 1)) !== 0) {
    throw new DbKeyBackupError('BAD_FILE', 'unsupported key derivation parameters')
  }
  if (k.r !== SCRYPT_R || k.p !== SCRYPT_P || o.aead !== AEAD || typeof o.created_at !== 'string') {
    throw new DbKeyBackupError('BAD_FILE', 'unsupported parameters')
  }
  const salt = unb64u(k.salt, 'salt')
  const nonce = unb64u(o.nonce, 'nonce')
  const ct = unb64u(o.ciphertext, 'ciphertext')
  if (salt.length !== 16 || nonce.length !== 12 || ct.length < 17) throw new DbKeyBackupError('BAD_FILE', 'field lengths')
  const header: BackupHeader = { format: o.format, v: o.v, created_at: o.created_at, kdf: { name: 'scrypt', N: k.N, r: k.r, p: k.p, salt: k.salt }, aead: o.aead }
  const key = deriveKey(pass, salt, k.N, k.r, k.p)
  let plain: Buffer
  try {
    const d = createDecipheriv('aes-256-gcm', key, nonce)
    d.setAAD(aadOf(header))
    d.setAuthTag(ct.subarray(ct.length - 16))
    plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()])
  } catch {
    throw new DbKeyBackupError('BAD_PASSPHRASE', 'wrong passphrase or the file was changed')
  } finally {
    key.fill(0)
  }
  try {
    const parsed = JSON.parse(plain.toString('utf8'))
    const keys = parsed?.keys
    if (!Array.isArray(keys) || keys.length === 0) throw new Error('no keys')
    const seen = new Set<string>()
    for (const r of keys) {
      if (typeof r?.name !== 'string' || !KEY_NAME_RE.test(r.name) || seen.has(r.name)) throw new Error('name')
      if (typeof r?.key !== 'string' || !/^[0-9a-f]{64}$/.test(r.key)) throw new Error('key')
      seen.add(r.name)
    }
    return keys.map((r: KeyRecord) => ({ name: r.name, key: r.key }))
  } catch {
    throw new DbKeyBackupError('BAD_FILE', 'backup content is not valid')
  } finally {
    plain.fill(0)
  }
}

/** Key files present under `root`, as backup names ("electron-data/orchestrator.key", ...). */
export function listDbKeyNames(root: string = defaultKeyRoot()): string[] {
  const names: string[] = []
  if (existsSync(join(root, 'electron-data'))) {
    for (const f of readdirSync(join(root, 'electron-data')).sort()) {
      const name = `electron-data/${f}`
      if (KEY_NAME_RE.test(name)) names.push(name)
    }
  }
  if (existsSync(join(root, 'connect-offers.key'))) names.push('connect-offers.key')
  return names
}

function pathOf(root: string, name: string): string {
  return join(root, ...name.split('/'))
}

function writeFileAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
}

export interface ExportResult {
  file: string
  names: string[]
}

/**
 * Unwrap every database key under `root` and write them sealed under `passphrase` to `outPath`.
 * Refuses to overwrite an existing file. A key file this OS account cannot unwrap fails the export.
 */
export function exportDbKeys(
  outPath: string,
  passphrase: string,
  opts: { root?: string; scryptN?: number } = {},
): ExportResult {
  checkPassphrase(passphrase)
  if (existsSync(outPath)) throw new DbKeyBackupError('EXISTS', `backup file already exists: ${outPath}`)
  const root = opts.root ?? defaultKeyRoot()
  const names = listDbKeyNames(root)
  if (names.length === 0) throw new DbKeyBackupError('NO_KEYS', `no database keys under ${root}`)
  const records: KeyRecord[] = []
  for (const name of names) {
    const key = loadWrappedKey(pathOf(root, name))
    if (!key) continue
    records.push({ name, key: key.toString('hex') })
    key.fill(0)
  }
  const text = seal(records, passphrase, opts.scryptN ?? DEFAULT_SCRYPT_N)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileAtomic(outPath, text)
  return { file: outPath, names: records.map((r) => r.name) }
}

export interface RestoreResult {
  /** Written because no key file was there. */
  created: string[]
  /** Already present with the same key. */
  unchanged: string[]
  /** Replaced; the previous file was kept as `<file>.replaced-<time>.bak`. */
  replaced: string[]
}

/**
 * Restore the keys in `inPath` under `root`, wrapped by this machine's OS account.
 * Every key is checked before anything is written:
 *   - no key file: created
 *   - same key: unchanged
 *   - a key file this OS account cannot unwrap (copied from another machine): replaced
 *   - a different, readable key: CONFLICT, unless `replace` (the database it protects becomes
 *     unreadable; use it when the database files were copied over from the old machine)
 * Replaced files are kept as backups. Run it with WR Desk closed.
 */
export function restoreDbKeys(
  inPath: string,
  passphrase: string,
  opts: { root?: string; replace?: boolean } = {},
): RestoreResult {
  assertSecureStorageUsable()
  const root = opts.root ?? defaultKeyRoot()
  let text: string
  try {
    text = readFileSync(inPath, 'utf8')
  } catch {
    throw new DbKeyBackupError('BAD_FILE', `cannot read ${inPath}`)
  }
  const records = open(text, passphrase)
  const plan: Array<{ name: string; path: string; key: Buffer; action: 'create' | 'same' | 'replace' }> = []
  try {
    for (const r of records) {
      const path = pathOf(root, r.name)
      const key = Buffer.from(r.key, 'hex')
      let action: 'create' | 'same' | 'replace' = 'create'
      if (existsSync(path)) {
        let current: Buffer | null = null
        try {
          current = loadWrappedKey(path)
        } catch (e) {
          if (!(e instanceof WrappedKeyError)) throw e
          action = 'replace' // unreadable here: a copy from another machine or OS installation
        }
        if (current) {
          action = current.equals(key) ? 'same' : 'replace'
          current.fill(0)
          if (action === 'replace' && !opts.replace) {
            throw new DbKeyBackupError('CONFLICT', `${r.name} exists with a different key; nothing was restored`)
          }
        }
      }
      plan.push({ name: r.name, path, key, action })
    }
    const result: RestoreResult = { created: [], unchanged: [], replaced: [] }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    for (const step of plan) {
      if (step.action === 'same') {
        result.unchanged.push(step.name)
        continue
      }
      mkdirSync(dirname(step.path), { recursive: true })
      if (step.action === 'replace') copyFileSync(step.path, `${step.path}.replaced-${stamp}.bak`)
      writeWrappedKey(step.path, step.key, { replace: step.action === 'replace' })
      ;(step.action === 'replace' ? result.replaced : result.created).push(step.name)
    }
    return result
  } finally {
    for (const step of plan) step.key.fill(0)
  }
}

/** Tests only: seal arbitrary records (for refusal tests of crafted files). */
export function _sealForTests(records: Array<{ name: string; key: string }>, passphrase: string, scryptN = MIN_SCRYPT_N): string {
  return seal(records, passphrase, scryptN)
}

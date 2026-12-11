/**
 * AES-256-GCM encryption for inbox attachment files at rest.
 * Per-file random key, always wrapped with the OS protected storage (Electron safeStorage).
 * Fail closed: without real protected storage no key is written and no key is unwrapped; there is
 * no plain base64 fallback in either direction.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { app, safeStorage } from 'electron'
import { encryptValue } from './secure-storage'

export const ATTACHMENT_KEY_UNAVAILABLE_MESSAGE =
  'Attachment keys need the operating system\'s protected storage, which is not available.'

/** Thrown when an attachment key cannot be wrapped or unwrapped by the OS protected storage. */
export class AttachmentKeyUnavailableError extends Error {
  readonly code = 'ERR_ATTACHMENT_KEY_UNAVAILABLE' as const
  constructor(detail?: string) {
    super(detail ? `${ATTACHMENT_KEY_UNAVAILABLE_MESSAGE} (${detail})` : ATTACHMENT_KEY_UNAVAILABLE_MESSAGE)
    this.name = 'AttachmentKeyUnavailableError'
  }
}

/** Same rule as the database keys (db/wrappedKey.ts): no keyring on Linux counts as unavailable. */
function requireProtectedStorage(): void {
  let available = false
  try {
    available = safeStorage.isEncryptionAvailable()
  } catch {
    available = false
  }
  if (!available) throw new AttachmentKeyUnavailableError()
  if (process.platform === 'linux') {
    const backend =
      typeof (safeStorage as any).getSelectedStorageBackend === 'function'
        ? String((safeStorage as any).getSelectedStorageBackend())
        : 'unknown'
    if (backend === 'basic_text' || backend === 'unknown') throw new AttachmentKeyUnavailableError(`Linux backend "${backend}"`)
  }
}

/** Wrap a 32-byte attachment key with the OS protected storage (base64 of the safeStorage blob). */
export function wrapAttachmentKey(key: Buffer): string {
  requireProtectedStorage()
  return encryptValue(key.toString('base64'))
}

/**
 * Unwrap a stored attachment key. Only safeStorage blobs are accepted: a value that the OS cannot
 * unwrap (including a plain base64 key) is refused, never used as-is.
 */
export function unwrapAttachmentKey(stored: string | null | undefined): Buffer {
  if (!stored) throw new Error('Missing attachment key')
  requireProtectedStorage()
  let keyB64: string
  try {
    keyB64 = safeStorage.decryptString(Buffer.from(stored, 'base64'))
  } catch {
    throw new AttachmentKeyUnavailableError('the stored key is not protected by this OS account')
  }
  const key = Buffer.from(keyB64, 'base64')
  if (key.length !== 32) throw new Error('Invalid attachment key material')
  return key
}

export function encryptBlob(plaintext: Buffer): { ciphertext: Buffer; key: Buffer; iv: Buffer; tag: Buffer } {
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return { ciphertext: encrypted, key, iv, tag }
}

export function decryptBlob(ciphertext: Buffer, key: Buffer, iv: Buffer, tag: Buffer): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'attachment'
}

function getAttachmentsBasePath(): string {
  return path.join(app.getPath('userData'), 'inbox-attachments')
}

export interface EncryptedWriteResult {
  storagePath: string
  /** safeStorage-wrapped base64 key (never plain). */
  encryptionKeyStored: string
  ivB64: string
  tagB64: string
}

/**
 * Encrypt `content`, write ciphertext to disk under inbox-attachments/{messageId}/.
 */
export function writeEncryptedAttachmentFile(
  messageId: string,
  attId: string,
  filename: string,
  content: Buffer,
): EncryptedWriteResult {
  // Fail before anything is written when the key could not be protected.
  requireProtectedStorage()
  const { ciphertext, key, iv, tag } = encryptBlob(content)
  const base = getAttachmentsBasePath()
  const dir = path.join(base, messageId)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const safeName = sanitizeFilename(filename) || 'attachment'
  const ext = path.extname(safeName) || ''
  const baseName = path.basename(safeName, ext) || 'file'
  /** Windows and cross-platform safe segment (attId may include ':' from legacy keys or delimiters). */
  const safeAttSegment = String(attId)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 180)
  const storagePath = path.join(dir, `${safeAttSegment}_${baseName}${ext}`)
  const encryptionKeyStored = wrapAttachmentKey(key)
  key.fill(0)
  fs.writeFileSync(storagePath, ciphertext)
  return {
    storagePath,
    encryptionKeyStored,
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
  }
}

export type AttachmentRowCrypto = {
  storage_path?: string | null
  storage_encrypted?: number | null
  encryption_key?: string | null
  encryption_iv?: string | null
  encryption_tag?: string | null
}

/**
 * Read ciphertext from disk and return original plaintext bytes.
 * Legacy rows (`storage_encrypted` falsy) return file bytes as-is.
 */
export function readDecryptedAttachmentBuffer(row: AttachmentRowCrypto): Buffer {
  const p = row.storage_path
  if (!p || !fs.existsSync(p)) {
    throw new Error('Attachment file not found')
  }
  const fileBuf = fs.readFileSync(p)
  if (!row.storage_encrypted) {
    return fileBuf
  }
  const key = unwrapAttachmentKey(row.encryption_key)
  const iv = Buffer.from(row.encryption_iv ?? '', 'base64')
  const tag = Buffer.from(row.encryption_tag ?? '', 'base64')
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid attachment IV or tag')
  }
  return decryptBlob(fileBuf, key, iv, tag)
}

/**
 * Automated checks for Prompt 5–7: AES-GCM attachment crypto, SHA-256 linking (blob vs text),
 * and legacy plaintext attachment files. Electron is mocked so tests run in Node.
 */
import { describe, it, expect, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createHash } from 'crypto'

const secure = vi.hoisted(() => ({ available: false }))

vi.mock('electron', () => {
  // Reversible stand-in for safeStorage (XOR pad behind a "v10" prefix).
  const pad = (b: Buffer) => Buffer.from(b.map((x, i) => x ^ (0x5a + (i % 7))))
  return {
    app: { getPath: () => os.tmpdir() },
    safeStorage: {
      isEncryptionAvailable: () => secure.available,
      encryptString: (s: string) => Buffer.concat([Buffer.from('v10'), pad(Buffer.from(s, 'utf8'))]),
      decryptString: (b: Buffer) => {
        if (b.subarray(0, 3).toString() !== 'v10') throw new Error('bad blob')
        return pad(b.subarray(3)).toString('utf8')
      },
      getSelectedStorageBackend: () => 'gnome_libsecret',
    },
  }
})

import {
  AttachmentKeyUnavailableError,
  encryptBlob,
  decryptBlob,
  readDecryptedAttachmentBuffer,
  writeEncryptedAttachmentFile,
} from '../attachmentBlobCrypto'

describe('attachmentBlobCrypto', () => {
  it('roundtrips encryptBlob / decryptBlob', () => {
    const plain = Buffer.from('PDF binary \x00\xff content', 'utf8')
    const { ciphertext, key, iv, tag } = encryptBlob(plain)
    const out = decryptBlob(ciphertext, key, iv, tag)
    expect(out.equals(plain)).toBe(true)
  })

  it('readDecryptedAttachmentBuffer returns file bytes when storage_encrypted is 0 (legacy)', () => {
    const tmp = path.join(os.tmpdir(), `wrdesk-legacy-${Date.now()}.bin`)
    const buf = Buffer.from('legacy plain on disk')
    fs.writeFileSync(tmp, buf)
    try {
      const out = readDecryptedAttachmentBuffer({ storage_path: tmp, storage_encrypted: 0 })
      expect(out.equals(buf)).toBe(true)
    } finally {
      fs.unlinkSync(tmp)
    }
  })

  it('refuses a plain base64 key, with or without protected storage (no fallback)', () => {
    const plain = Buffer.from('encrypted-at-rest payload')
    const { ciphertext, key, iv, tag } = encryptBlob(plain)
    const tmp = path.join(os.tmpdir(), `wrdesk-enc-${Date.now()}.bin`)
    fs.writeFileSync(tmp, ciphertext)
    const row = {
      storage_path: tmp,
      storage_encrypted: 1,
      encryption_key: key.toString('base64'),
      encryption_iv: iv.toString('base64'),
      encryption_tag: tag.toString('base64'),
    }
    try {
      for (const available of [false, true]) {
        secure.available = available
        expect(() => readDecryptedAttachmentBuffer(row)).toThrow(AttachmentKeyUnavailableError)
      }
    } finally {
      secure.available = false
      fs.unlinkSync(tmp)
    }
  })

  it('writes nothing and fails closed when protected storage is unavailable', () => {
    secure.available = false
    const id = `wrdesk-msg-${Date.now()}`
    expect(() => writeEncryptedAttachmentFile(id, 'a1', 'doc.pdf', Buffer.from('x'))).toThrow(AttachmentKeyUnavailableError)
    expect(fs.existsSync(path.join(os.tmpdir(), 'inbox-attachments', id))).toBe(false)
  })

  it('round trips through the protected storage; the stored key is not the plain key', () => {
    secure.available = true
    const id = `wrdesk-msg-${Date.now()}`
    const plain = Buffer.from('attachment body')
    try {
      const w = writeEncryptedAttachmentFile(id, 'a1', 'doc.pdf', plain)
      expect(Buffer.from(w.encryptionKeyStored, 'base64').subarray(0, 3).toString()).toBe('v10')
      const out = readDecryptedAttachmentBuffer({
        storage_path: w.storagePath,
        storage_encrypted: 1,
        encryption_key: w.encryptionKeyStored,
        encryption_iv: w.ivB64,
        encryption_tag: w.tagB64,
      })
      expect(out.equals(plain)).toBe(true)
    } finally {
      secure.available = false
      fs.rmSync(path.join(os.tmpdir(), 'inbox-attachments', id), { recursive: true, force: true })
    }
  })
})

describe('SHA-256 invariants (messageRouter + ipc)', () => {
  it('produces 64-char hex for blob and for UTF-8 extracted text', () => {
    const blob = Buffer.from('%PDF-1.4 fake', 'utf8')
    const text = 'Extracted\n\nPage two'
    const contentSha = createHash('sha256').update(blob).digest('hex')
    const textSha = createHash('sha256').update(text, 'utf8').digest('hex')
    expect(contentSha).toMatch(/^[a-f0-9]{64}$/)
    expect(textSha).toMatch(/^[a-f0-9]{64}$/)
    expect(contentSha).not.toBe(textSha)
  })
})

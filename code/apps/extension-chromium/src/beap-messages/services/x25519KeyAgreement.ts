/**
 * X25519 Key Agreement for BEAP (extension side)
 *
 * The device key RPCs (`beap.getDevicePublicKey`, `beap.deriveSharedSecret`) were removed in
 * step 8 of the hybrid-crypto work (design 4.4): the ECDH call was an unrestricted oracle.
 * BEAP v3 packages are built, sealed and opened in the desktop main process with per-handshake
 * key sets. The two functions below remain only so existing callers compile; they always throw.
 * This module is deleted with the legacy builder and decrypt paths (step 16).
 */

import { x25519 } from '@noble/curves/ed25519'
import { safeAtob } from './beapCrypto'

// =============================================================================
// Types (kept for API compatibility)
// =============================================================================

export interface X25519KeyPair {
  /** Private key (32 bytes, base64) - only present in old chrome.storage path */
  privateKey: string
  /** Public key (32 bytes, base64) - Safe to share */
  publicKey: string
  /** Key ID (first 8 bytes of SHA-256 of public key, hex) */
  keyId: string
  /** Creation timestamp */
  createdAt: number
}

export interface X25519KeyAgreementResult {
  /** Shared secret from ECDH (32 bytes) */
  sharedSecret: Uint8Array
  /** Method used for key derivation */
  method: 'X25519_ECDH'
}

// =============================================================================
// Error type
// =============================================================================

export class DeviceKeyNotFoundError extends Error {
  readonly code = 'DEVICE_KEY_NOT_FOUND' as const
  constructor(message?: string) {
    super(message ?? 'X25519 device key not found. Re-establish handshakes.')
    this.name = 'DeviceKeyNotFoundError'
  }
}

// =============================================================================
// Public API — device key operations via IPC
// =============================================================================

/**
 * The device X25519 key RPC (`beap.getDevicePublicKey`) was removed in step 8 (design 4.4).
 * Handshakes carry per-handshake key sets generated in the desktop app.
 * @throws Error always
 */
export async function getDeviceX25519PublicKey(): Promise<string> {
  throw new Error('[X25519] The device key RPC was removed; keys live in the desktop app')
}

/** chrome.storage.local key for the legacy device keypair; see `background.ts` (BEAP_EXPORT_DEVICE_KEY). */
export const BEAP_X25519_DEVICE_KEYPAIR_STORAGE_KEY = 'beap_x25519_device_keypair' as const

/**
 * Read the persisted X25519 device **public** key from chrome.storage.local.
 * Does not generate keys. Returns null if storage is unavailable, missing, or invalid.
 * Used for `handshake.accept` so the RPC carries the same stable key the extension still stores.
 */
export async function getPersistedDeviceX25519PublicKeyB64FromChromeStorage(): Promise<string | null> {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage?.local?.get) {
      return null
    }
    const stored = await chrome.storage.local.get(BEAP_X25519_DEVICE_KEYPAIR_STORAGE_KEY)
    const kp = stored[BEAP_X25519_DEVICE_KEYPAIR_STORAGE_KEY] as { publicKey?: unknown } | undefined
    if (!kp || typeof kp !== 'object') return null
    const pub = typeof kp.publicKey === 'string' ? kp.publicKey.trim() : ''
    if (!pub) return null
    const decoded = safeAtob(pub)
    if (decoded.length !== 32) return null
    return pub
  } catch {
    return null
  }
}

/**
 * The X25519 ECDH RPC (`beap.deriveSharedSecret`) was removed in step 8: it was an unrestricted
 * key-agreement oracle (design 4.4). BEAP v3 opens and seals packages inside the desktop app.
 * @throws Error always
 */
export async function deriveSharedSecretX25519(
  _peerPublicKeyBase64: string,
  _handshakeId = '(unknown)',
): Promise<X25519KeyAgreementResult> {
  throw new Error('[X25519] The ECDH RPC was removed; qBEAP is opened in the desktop app')
}

// =============================================================================
// Pure utility functions (kept for API compatibility — no key material)
// =============================================================================

function fromBase64(base64: string): Uint8Array {
  const binary = safeAtob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Low-level X25519 ECDH — kept for callers that already have key bytes.
 * Do NOT use for device key operations — use `deriveSharedSecretX25519` instead.
 */
export function x25519ECDH(
  peerPublicKeyBase64: string,
  localPrivateKeyBase64: string,
): Uint8Array {
  const peerPublicKey = fromBase64(peerPublicKeyBase64)
  const localPrivateKey = fromBase64(localPrivateKeyBase64)
  if (peerPublicKey.length !== 32) {
    throw new Error(`Invalid peer public key length: expected 32 bytes, got ${peerPublicKey.length}`)
  }
  if (localPrivateKey.length !== 32) {
    throw new Error(`Invalid local private key length: expected 32 bytes, got ${localPrivateKey.length}`)
  }
  return x25519.getSharedSecret(localPrivateKey, peerPublicKey)
}

/**
 * Check if a handshake has the required X25519 key material for qBEAP.
 */
export function hasValidX25519Key(peerPublicKeyBase64?: string): boolean {
  if (!peerPublicKeyBase64) return false
  try {
    const decoded = fromBase64(peerPublicKeyBase64)
    return decoded.length === 32
  } catch {
    return false
  }
}

/**
 * Validate X25519 public key format.
 * @throws Error if invalid
 */
export function validateX25519PublicKey(publicKeyBase64: string): void {
  if (!publicKeyBase64) throw new Error('X25519 public key is required')
  let decoded: Uint8Array
  try {
    decoded = fromBase64(publicKeyBase64)
  } catch {
    throw new Error('X25519 public key is not valid base64')
  }
  if (decoded.length !== 32) {
    throw new Error(`X25519 public key must be 32 bytes, got ${decoded.length}`)
  }
}

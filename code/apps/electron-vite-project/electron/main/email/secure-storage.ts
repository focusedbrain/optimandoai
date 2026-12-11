/**
 * Secure Storage for Email OAuth Tokens
 *
 * Uses Electron's safeStorage API (Windows DPAPI, macOS Keychain, etc.).
 * Fails closed in both directions: secrets are written only in protected form, and a stored value
 * is used only if it decrypts. There is no plain fallback for writes, for reads without protected
 * storage, for values that fail to decrypt, or for values stored unprotected by earlier builds.
 *
 * Enable verbose probes: `DEBUG_EMAIL_SECURE_STORAGE=1`
 */

import { safeStorage } from 'electron'

/** Gated diagnostics for DPAPI / safeStorage issues on Windows and other platforms. */
export const DEBUG_EMAIL_SECURE_STORAGE = process.env.DEBUG_EMAIL_SECURE_STORAGE === '1'

export function secureStorageDebug(tag: string, data?: Record<string, unknown>): void {
  if (!DEBUG_EMAIL_SECURE_STORAGE) return
  // eslint-disable-next-line no-console -- gated diagnostic
  console.log('[SecureStorageDebug]', tag, data ?? {})
}

/** Thrown when secrets cannot be encrypted for disk persistence — callers must fail closed. */
export const SECURE_STORAGE_UNAVAILABLE_MESSAGE =
  "E-mail credentials need the operating system's protected storage, which is not available."

export class SecureStorageUnavailableError extends Error {
  readonly code = 'SECURE_STORAGE_UNAVAILABLE' as const
  constructor(message = SECURE_STORAGE_UNAVAILABLE_MESSAGE) {
    super(message)
    this.name = 'SecureStorageUnavailableError'
  }
}

/**
 * Live check — do **not** cache: Electron may report unavailable briefly at startup, and
 * caching `false` would force plaintext paths for the whole session (regression).
 */
export function isSecureStorageAvailable(): boolean {
  try {
    const available = safeStorage.isEncryptionAvailable()
    secureStorageDebug('isEncryptionAvailable', { available })
    return available
  } catch (err) {
    secureStorageDebug('isEncryptionAvailable threw', {
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

export const PLAIN_CREDENTIAL_MESSAGE =
  'This e-mail credential was stored without protection by an earlier build, so please connect the account again.'

/** Thrown for a stored credential that is unprotected or does not decrypt — never used as-is. */
export class StoredCredentialUnusableError extends Error {
  readonly code = 'STORED_CREDENTIAL_UNUSABLE' as const
  constructor(message = PLAIN_CREDENTIAL_MESSAGE) {
    super(message)
    this.name = 'StoredCredentialUnusableError'
  }
}

/** One-shot boot probe — call from `app.whenReady()` when diagnostics enabled. */
export function logSecureStorageProbe(context: string): void {
  const available = isSecureStorageAvailable()
  const line = `[SecureStorage] probe (${context}): isEncryptionAvailable=${available}`
  if (available) {
    console.log(line)
  } else {
    console.error(`${line} — email account persistence will fail until DPAPI/keychain works for this user session.`)
  }
  secureStorageDebug('probe', { context, available })
}

/**
 * Encrypt a string for persistence. **Throws** {@link SecureStorageUnavailableError} if encryption is not available,
 * or if `encryptString` fails (no plaintext fallback).
 */
export function encryptValue(plaintext: string | undefined | null): string {
  const p = plaintext ?? ''
  if (!isSecureStorageAvailable()) {
    secureStorageDebug('encryptValue aborted', { reason: 'isEncryptionAvailable_false' })
    throw new SecureStorageUnavailableError()
  }

  try {
    const encrypted = safeStorage.encryptString(p)
    return encrypted.toString('base64')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[SecureStorage] encryptString failed:', msg)
    secureStorageDebug('encryptString failed', { message: msg })
    throw new SecureStorageUnavailableError(
      `Could not encrypt secret for storage: ${msg}. Your OS secure storage may be misconfigured.`,
    )
  }
}

/**
 * Decrypt a stored credential. **Throws** {@link SecureStorageUnavailableError} without protected
 * storage and {@link StoredCredentialUnusableError} if the value does not decrypt (including a value
 * stored unprotected by an earlier build). An empty value stays empty.
 */
export function decryptValue(encrypted: string | undefined | null): string {
  if (encrypted == null || encrypted === '') {
    return ''
  }
  if (!isSecureStorageAvailable()) {
    secureStorageDebug('decryptValue refused', { reason: 'isEncryptionAvailable_false' })
    throw new SecureStorageUnavailableError()
  }
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
  } catch {
    secureStorageDebug('decryptValue refused', { reason: 'decrypt_failed' })
    throw new StoredCredentialUnusableError()
  }
}

export interface OAuthTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scope?: string
  oauthClientId?: string
  gmailRefreshUsesSecret?: boolean
  gmailOAuthClientSecret?: string
}

export function encryptOAuthTokens(tokens: OAuthTokens): {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scope: string
  oauthClientId?: string
  gmailRefreshUsesSecret?: boolean
  gmailOAuthClientSecret?: string
  _encrypted: boolean
} {
  const gmailOAuthClientSecret =
    tokens.gmailOAuthClientSecret && tokens.gmailOAuthClientSecret.trim()
      ? encryptValue(tokens.gmailOAuthClientSecret.trim())
      : undefined
  return {
    accessToken: encryptValue(tokens.accessToken),
    refreshToken: encryptValue(tokens.refreshToken),
    expiresAt: tokens.expiresAt,
    scope: tokens.scope ?? '',
    oauthClientId: tokens.oauthClientId,
    gmailRefreshUsesSecret: tokens.gmailRefreshUsesSecret,
    ...(gmailOAuthClientSecret ? { gmailOAuthClientSecret } : {}),
    _encrypted: true,
  }
}

export function decryptOAuthTokens(stored: {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scope?: string
  oauthClientId?: string
  gmailRefreshUsesSecret?: boolean
  gmailOAuthClientSecret?: string
  _encrypted?: boolean
}): OAuthTokens {
  const decryptOptionalSecret = (v: string | undefined): string | undefined => {
    if (v == null || v === '') return undefined
    return decryptValue(v)
  }

  if (stored._encrypted === false) {
    // Tokens stored unprotected by an earlier build are refused, never used as-is.
    throw new StoredCredentialUnusableError()
  }

  console.log('[SecureStorage] Decrypting tokens, _encrypted:', stored._encrypted)
  return {
    accessToken: decryptValue(stored.accessToken),
    refreshToken: decryptValue(stored.refreshToken),
    expiresAt: stored.expiresAt,
    scope: stored.scope,
    oauthClientId: stored.oauthClientId,
    gmailRefreshUsesSecret: stored.gmailRefreshUsesSecret,
    gmailOAuthClientSecret: decryptOptionalSecret(stored.gmailOAuthClientSecret),
  }
}

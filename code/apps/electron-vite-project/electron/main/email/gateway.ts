/**
 * Email Gateway Service
 * 
 * The main entry point for all email operations.
 * Provides a unified interface over multiple email providers.
 * All data returned is sanitized - no raw HTML or binary content.
 */

import { assertExternalMailNotParked, isExternalMailParked, logExternalMailParked } from './externalMailPark'
import { isRemoteMailChangesEnabled, logHeldRemoteMailChange, MAIL_SAFETY_SWITCH_OFF_MESSAGE, RemoteMailChangesDisabledError } from './mailSafetySwitch'
import { app } from 'electron'
import { isUserDataPathBootstrapped } from '../../userDataBootstrapState'
import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'

/**
 * Generate a unique ID
 */
function generateId(): string {
  return crypto.randomUUID()
}
import {
  IEmailGateway,
  EmailAccountConfig,
  EmailAccountInfo,
  SanitizedMessage,
  SanitizedMessageDetail,
  AttachmentMeta,
  ExtractedAttachmentText,
  MessageSearchOptions,
  SendEmailPayload,
  SendResult,
  SyncStatus,
  CustomImapSmtpConnectPayload,
  type ImapLifecycleValidationResult,
  type ImapReconnectHints,
} from './types'
import { isLikelyEmailAuthError } from './emailAuthErrors'
import { IEmailProvider, RawEmailMessage } from './providers/base'
import { GmailProvider, gmailProvider } from './providers/gmail'
import {
  resolveGmailOAuthForConnect,
  defaultGmailOAuthCredentialSource,
  type GmailOAuthCredentialSource,
} from './gmailOAuthResolve'
import { logOAuthDiagnostic } from './googleOAuthBuiltin'
import { OutlookProvider, outlookProvider } from './providers/outlook'
import { ZohoProvider, zohoProvider } from './providers/zoho'
import { ImapProvider } from './providers/imap'
import {
  sanitizeHtmlToText,
  sanitizeSubject,
  sanitizeEmailAddress,
  sanitizeDisplayName,
  generateSnippet
} from './sanitizer'
import { extractPdfText, isPdfFile, supportsTextExtraction } from './pdf-extractor'
import { assertNoInlineParse } from './inlineParseGuard'
import {
  encryptOAuthTokens,
  decryptOAuthTokens,
  isSecureStorageAvailable,
  encryptValue,
  decryptValue,
  SecureStorageUnavailableError,
  PLAIN_CREDENTIAL_MESSAGE,
} from './secure-storage'
import { getProviderAccountCapabilities } from './domain/capabilitiesRegistry'
import { getFoldersForAccountOperation, resolveMailboxesForAccount } from './domain/mailboxResolution'
import { findExistingMailboxAccountInList } from './domain/mailboxAccountDedupe'
import type {
  OrchestratorRemoteOperation,
  OrchestratorRemoteApplyResult,
  OrchestratorRemoteApplyContext,
} from './domain/orchestratorRemoteTypes'
import { orchestratorRemoteFromImapLifecycleFields } from './domain/mailboxLifecycleMapping'
import { validateCustomImapSmtpPayload } from './domain/customImapSmtpPayloadValidation'
import { normalizeSecurityMode } from './domain/securityModeNormalize'
import { emailAccountsDebugLog, emailDebugLog, gmailPersistenceDebugLog } from './emailDebug'
import { stopAutoSyncLoopForAccount } from './autoSyncLoopRegistry'
import { purgeAccountLedgerState } from './accountDeletePersistence'

/** Surface to listAccounts IPC/HTTP — not a second store; mirrors last load + last save attempt. */
export type EmailAccountsCredentialDecryptIssue = {
  accountId: string
  kind: 'oauth' | 'imap' | 'smtp'
  message: string
}

export type EmailAccountsPersistenceDiagnostics = {
  accountsFilePath: string
  load:
    | { ok: true; fileMissing?: boolean }
    | { ok: false; phase: 'read' | 'parse'; message: string }
  credentialDecryptIssues: EmailAccountsCredentialDecryptIssue[]
  lastPersistOk: boolean | null
  lastPersistError: string | null
  lastPersistAtMs: number | null
  /** `safeStorage.isEncryptionAvailable()` at list time — new encrypted saves require `true`. */
  secureStorageAvailable: boolean
  /** Last startup `loadAccounts()` result — primary file vs `.bak`, row count after decrypt. */
  rehydrateSnapshot?: { source: 'primary' | 'backup'; rowCount: number }
}

let emailAccountsPersistenceDiagnostics: EmailAccountsPersistenceDiagnostics = {
  accountsFilePath: '',
  load: { ok: true },
  credentialDecryptIssues: [],
  lastPersistOk: null,
  lastPersistError: null,
  lastPersistAtMs: null,
  secureStorageAvailable: false,
}

/** New-account sync defaults; `syncWindowDays` 0 = all mail, else clamp to a sane range. */
function normalizeNewAccountSyncWindowDays(syncWindowDays?: number): number {
  if (syncWindowDays === 0) return 0
  if (typeof syncWindowDays === 'number' && Number.isFinite(syncWindowDays)) {
    const d = Math.round(syncWindowDays)
    if (d === 0) return 0
    if (d > 0 && d <= 3650) return d
  }
  return 30
}

function newAccountSyncBlock(syncWindowDays?: number): NonNullable<EmailAccountConfig['sync']> {
  const days = normalizeNewAccountSyncWindowDays(syncWindowDays)
  return {
    maxAgeDays: 0,
    syncWindowDays: days,
    maxMessagesPerPull: 500,
    analyzePdfs: true,
    batchSize: 50,
  }
}

/** Disk JSON may use boolean `true` or a mistaken string `"true"` — both mean "password field is sealed for disk". */
function isDiskEncryptedPasswordFlag(v: unknown): boolean {
  return v === true || v === 'true'
}

/**
 * After load, successful decrypt sets `_encrypted` false with plaintext in memory.
 * If decrypt did not produce usable plaintext, `imap`/`smtp` may still be sealed — do not use as IMAP password.
 */
function isImapSmtpPasswordStillSealedForDisk(
  slice: { _encrypted?: boolean; password?: string } | undefined,
): boolean {
  return !!slice && isDiskEncryptedPasswordFlag(slice._encrypted)
}

/**
 * Ephemeral IMAP paths use `getProvider` + `connect` instead of `getConnectedProvider` — keep the same
 * sealed-ciphertext / missing-password rules so ciphertext is never sent as the login password.
 */
function assertImapCredentialsUsableForConnect(account: EmailAccountConfig): void {
  if (account.provider !== 'imap') return
  if (!account.imap) {
    throw new Error('IMAP password is missing — account may need to be reconnected.')
  }
  if (isImapSmtpPasswordStillSealedForDisk(account.imap)) {
    throw new Error(
      'Stored IMAP credentials could not be decrypted. Remove the account and connect again, or update credentials.',
    )
  }
  const pw = account.imap.password
  if (pw == null || String(pw).trim().length === 0) {
    throw new Error('IMAP password is missing — account may need to be reconnected.')
  }
}

function decryptImapSmtpPasswords(account: EmailAccountConfig): EmailAccountConfig {
  if (account.provider !== 'imap') return account
  let next: EmailAccountConfig = { ...account }
  // Called on rows read from disk only: a non-empty password without the encrypted flag was stored
  // unprotected by an earlier build. It is refused, never used as-is (fail closed).
  for (const [slice, label] of [[next.imap, 'IMAP'], [next.smtp, 'SMTP']] as const) {
    if (slice && !isDiskEncryptedPasswordFlag(slice._encrypted) && String(slice.password ?? '').length > 0) {
      console.error(`[EmailGateway] ${label} password stored without protection — refused`, { accountId: account.id })
      return {
        ...next,
        status: 'error',
        lastError: `Stored ${label} credentials: ${PLAIN_CREDENTIAL_MESSAGE}`,
      }
    }
  }
  if (next.imap && isDiskEncryptedPasswordFlag(next.imap._encrypted)) {
    const rawImap = next.imap.password
    try {
      const plain = decryptValue(rawImap)
      const rawLen = String(rawImap ?? '').trim().length
      if (rawLen > 0 && plain.length === 0) {
        console.error('[EmailGateway] IMAP decrypt produced empty plaintext (suspected decrypt failure)', {
          accountId: account.id,
          email: account.email,
          imapEncryptedFlag: next.imap._encrypted,
          rawLength: rawLen,
        })
        return {
          ...next,
          status: 'error',
          lastError: 'Failed to decrypt stored IMAP credentials. Please remove the account and connect again.',
        }
      }
      console.log(
        '[Gateway] IMAP decrypt: _encrypted=',
        next.imap._encrypted,
        'decrypted length=',
        plain.length,
      )
      next = {
        ...next,
        imap: {
          host: next.imap.host,
          port: next.imap.port,
          security: next.imap.security,
          username: next.imap.username,
          password: plain,
          /** In-memory value is always plaintext; disk uses `_encrypted` + ciphertext. */
          _encrypted: false,
        },
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[EmailGateway] IMAP credentials refused (not decryptable or no protected storage)', {
        accountId: account.id,
        email: account.email,
        imapEncryptedFlag: account.imap?._encrypted,
        errorMessage: msg,
      })
      return {
        ...next,
        status: 'error',
        lastError: 'Failed to decrypt stored IMAP credentials. Please remove the account and connect again.',
      }
    }
  }
  if (next.smtp && isDiskEncryptedPasswordFlag(next.smtp._encrypted)) {
    const rawSmtp = next.smtp.password
    try {
      const plain = decryptValue(rawSmtp)
      const rawLen = String(rawSmtp ?? '').trim().length
      if (rawLen > 0 && plain.length === 0) {
        console.error('[EmailGateway] SMTP decrypt produced empty plaintext (suspected decrypt failure)', {
          accountId: account.id,
          email: account.email,
          smtpEncryptedFlag: next.smtp._encrypted,
          rawLength: rawLen,
        })
        return {
          ...next,
          status: 'error',
          lastError: 'Failed to decrypt stored SMTP credentials. Please remove the account and connect again.',
        }
      }
      console.log(
        '[Gateway] SMTP decrypt: _encrypted=',
        next.smtp._encrypted,
        'decrypted length=',
        plain.length,
      )
      next = {
        ...next,
        smtp: {
          host: next.smtp.host,
          port: next.smtp.port,
          security: next.smtp.security,
          username: next.smtp.username,
          password: plain,
          _encrypted: false,
        },
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[EmailGateway] SMTP credentials refused (not decryptable or no protected storage)', {
        accountId: account.id,
        email: account.email,
        smtpEncryptedFlag: account.smtp?._encrypted,
        errorMessage: msg,
      })
      return {
        ...next,
        status: 'error',
        lastError: 'Failed to decrypt stored SMTP credentials. Please remove the account and connect again.',
      }
    }
  }
  return next
}

/**
 * Shallow-merge nested IMAP/SMTP patches without letting explicit `undefined` wipe passwords.
 * `{ ...prev, ...patch }` sets `password: undefined` when the patch omits it but the IPC layer passes undefined.
 */
function mergeImapSmtpCredentials<T extends Record<string, unknown>>(prev: T, patch: Partial<T>): T {
  const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>
  return { ...prev, ...defined }
}

function encryptImapSmtpPasswordsForDisk(account: EmailAccountConfig): EmailAccountConfig {
  if (account.provider !== 'imap' || !account.imap) return account

  /**
   * Successful load sets `_encrypted: false` with plaintext in memory before save.
   * If decrypt failed, `imap`/`smtp` stay sealed (`_encrypted` true + ciphertext) — persist as-is so the next
   * launch can retry decrypt; do not run `encryptValue` on ciphertext (would double-wrap).
   */
  let imap: NonNullable<EmailAccountConfig['imap']>
  if (isImapSmtpPasswordStillSealedForDisk(account.imap)) {
    imap = {
      host: account.imap.host,
      port: account.imap.port,
      security: account.imap.security,
      username: account.imap.username,
      password: account.imap.password,
      _encrypted: account.imap._encrypted,
    }
    console.log('[Gateway] IMAP encrypt: pass-through sealed blob (decrypt not applied in memory)', account.id)
  } else {
    /** Never persist `undefined` — JSON.stringify omits it and the password would be lost on reload. */
    const imapPlain = String(account.imap.password ?? '')
    if (imapPlain.length === 0) {
      console.error('[Gateway] encryptImapSmtpPasswordsForDisk: IMAP password is empty for account', account.id)
    }
    const imapEncrypted = encryptValue(imapPlain)
    console.log(
      '[Gateway] IMAP encrypt: password length=',
      imapPlain.length,
      'encrypted length=',
      imapEncrypted.length,
    )
    imap = {
      host: account.imap.host,
      port: account.imap.port,
      security: account.imap.security,
      username: account.imap.username,
      password: imapEncrypted,
      _encrypted: true,
    }
  }

  let smtp: EmailAccountConfig['smtp']
  if (account.smtp) {
    if (isImapSmtpPasswordStillSealedForDisk(account.smtp)) {
      smtp = {
        host: account.smtp.host,
        port: account.smtp.port,
        security: account.smtp.security,
        username: account.smtp.username,
        password: account.smtp.password,
        _encrypted: account.smtp._encrypted,
      }
      console.log('[Gateway] SMTP encrypt: pass-through sealed blob (decrypt not applied in memory)', account.id)
    } else {
      const smtpPlain = String(account.smtp.password ?? '')
      const smtpEncrypted = encryptValue(smtpPlain)
      console.log(
        '[Gateway] SMTP encrypt: password length=',
        smtpPlain.length,
        'encrypted length=',
        smtpEncrypted.length,
      )
      smtp = {
        host: account.smtp.host,
        port: account.smtp.port,
        security: account.smtp.security,
        username: account.smtp.username,
        password: smtpEncrypted,
        _encrypted: true,
      }
    }
  } else {
    smtp = undefined
  }

  /** Disk snapshot only — never assign this return value onto `this.accounts` (memory stays plaintext). */
  return { ...account, imap, smtp }
}

/**
 * Storage file for email accounts
 */
function getAccountsPath(): string {
  if (!app.isPackaged && !isUserDataPathBootstrapped()) {
    console.error(
      '[EmailGateway] INVARIANT VIOLATION: getAccountsPath() before bootstrapUserData — ' +
        'accounts may load from the default Electron userData path instead of ~/.opengiraffe/electron-data',
    )
  }
  const userData = app.getPath('userData')
  const accountsPath = path.join(userData, 'email-accounts.json')
  emailAccountsDebugLog('getAccountsPath() =', accountsPath)
  return accountsPath
}

let startupPersistenceLogged = false

/** One-line startup diagnostic — first `listAccounts` call (recurrence visible in logs). */
function logStartupPersistenceOnce(): void {
  if (startupPersistenceLogged) return
  startupPersistenceLogged = true
  const d = emailAccountsPersistenceDiagnostics
  const rowCount = d.rehydrateSnapshot?.rowCount ?? 'n/a'
  const loadDetail =
    d.load.ok === false
      ? `loadOk=false phase=${d.load.phase}`
      : d.load.ok && 'fileMissing' in d.load && d.load.fileMissing
        ? 'loadOk=true fileMissing=true'
        : 'loadOk=true'
  console.log(
    `[EmailGateway] startup persistence: accountsFilePath=${getAccountsPath()} rowCount=${rowCount} ${loadDetail}`,
  )
}

function getAccountsBackupPath(): string {
  return `${getAccountsPath()}.bak`
}

/** Before overwriting email-accounts.json, copy prior file so a bad write or parse can be recovered. */
function backupAccountsFileIfExists(): void {
  const p = getAccountsPath()
  if (!fs.existsSync(p)) return
  try {
    fs.copyFileSync(p, getAccountsBackupPath())
    gmailPersistenceDebugLog('Backed up accounts file to .bak')
  } catch (e) {
    gmailPersistenceDebugLog('accounts .bak copy skipped:', e instanceof Error ? e.message : e)
  }
}

/**
 * Load accounts from disk with decryption of OAuth tokens
 */
function loadAccounts(): EmailAccountConfig[] {
  // EXTERNAL_MAIL_PARKED: email-accounts.json is neither read nor changed while parked.
  assertExternalMailNotParked('email-accounts.json load')
  const accountsPath = getAccountsPath()
  emailAccountsPersistenceDiagnostics.accountsFilePath = accountsPath
  emailAccountsPersistenceDiagnostics.credentialDecryptIssues = []
  emailAccountsPersistenceDiagnostics.load = { ok: true }

  emailAccountsDebugLog('Loading accounts from:', accountsPath, 'secure storage:', isSecureStorageAvailable())

  if (!fs.existsSync(accountsPath)) {
    emailAccountsPersistenceDiagnostics.load = { ok: true, fileMissing: true }
    emailAccountsDebugLog('No accounts file found, starting fresh')
    gmailPersistenceDebugLog('loadAccounts: no file (fresh install / no accounts saved yet)')
    return []
  }

  const tryParseAccountsFile = (
    label: 'primary' | 'backup',
    text: string,
  ): { accounts?: EmailAccountConfig[] } | null => {
    try {
      return JSON.parse(text) as { accounts?: EmailAccountConfig[] }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      gmailPersistenceDebugLog(`loadAccounts parse failed (${label}):`, msg)
      return null
    }
  }

  let rawText: string | null = null
  let loadSource: 'primary' | 'backup' = 'primary'
  try {
    rawText = fs.readFileSync(accountsPath, 'utf-8')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    emailAccountsDebugLog('loadAccounts read failure (primary):', msg)
    const bak = getAccountsBackupPath()
    if (fs.existsSync(bak)) {
      try {
        rawText = fs.readFileSync(bak, 'utf-8')
        loadSource = 'backup'
        gmailPersistenceDebugLog('Loaded accounts from .bak after primary read failed')
        emailAccountsPersistenceDiagnostics.load = {
          ok: false,
          phase: 'read',
          message: `Primary file unreadable (${msg}); recovered from backup.`,
        }
      } catch (bakErr) {
        const bmsg = bakErr instanceof Error ? bakErr.message : String(bakErr)
        emailAccountsPersistenceDiagnostics.load = { ok: false, phase: 'read', message: `${msg}; backup: ${bmsg}` }
        console.error('[EmailGateway] Error reading accounts file and backup:', err, bakErr)
        gmailPersistenceDebugLog('loadAccounts: read failed (primary and backup)', msg, bmsg)
        return []
      }
    } else {
      emailAccountsPersistenceDiagnostics.load = { ok: false, phase: 'read', message: msg }
      console.error('[EmailGateway] Error reading accounts file:', err)
      gmailPersistenceDebugLog('loadAccounts: read failed (no backup)', msg)
      return []
    }
  }

  if (rawText == null) {
    emailAccountsPersistenceDiagnostics.load = { ok: false, phase: 'read', message: 'No account file content' }
    return []
  }

  let data: { accounts?: EmailAccountConfig[] } | null = tryParseAccountsFile(loadSource, rawText)
  if (!data && loadSource === 'primary') {
    const msg = 'Invalid JSON in email-accounts.json'
    const bak = getAccountsBackupPath()
    if (fs.existsSync(bak)) {
      try {
        const bakText = fs.readFileSync(bak, 'utf-8')
        data = tryParseAccountsFile('backup', bakText)
        if (data) {
          gmailPersistenceDebugLog('Recovered accounts from .bak after primary JSON parse failed')
          emailAccountsPersistenceDiagnostics.load = {
            ok: false,
            phase: 'parse',
            message: `${msg} — recovered from backup.`,
          }
        }
      } catch (bakErr) {
        console.error('[EmailGateway] Backup read after parse fail:', bakErr)
      }
    }
    if (!data) {
      emailAccountsPersistenceDiagnostics.load = { ok: false, phase: 'parse', message: msg }
      console.error('[EmailGateway] Error parsing accounts JSON (primary; no usable backup)')
      gmailPersistenceDebugLog('loadAccounts: parse failed (primary; no usable backup)')
      return []
    }
  } else if (!data) {
    emailAccountsPersistenceDiagnostics.load = { ok: false, phase: 'parse', message: 'Invalid JSON in backup' }
    return []
  }

  const accounts = data.accounts || []
  emailAccountsDebugLog('Parsed', accounts.length, 'account rows from disk')

  const loaded = accounts.map((account: EmailAccountConfig) => {
    let next: EmailAccountConfig = account
    if (account.oauth) {
      try {
        const decrypted = decryptOAuthTokens(account.oauth as any)
        const oauth: NonNullable<EmailAccountConfig['oauth']> = {
          accessToken: decrypted.accessToken,
          refreshToken: decrypted.refreshToken,
          expiresAt: decrypted.expiresAt,
          scope: decrypted.scope ?? '',
          oauthClientId: decrypted.oauthClientId,
          gmailRefreshUsesSecret: decrypted.gmailRefreshUsesSecret,
          ...(decrypted.gmailOAuthClientSecret
            ? { gmailOAuthClientSecret: decrypted.gmailOAuthClientSecret }
            : {}),
        }
        next = { ...next, oauth }
      } catch (err) {
        console.error('[EmailGateway] Failed to decrypt tokens for account:', account.id, err)
        emailAccountsPersistenceDiagnostics.credentialDecryptIssues.push({
          accountId: account.id,
          kind: 'oauth',
          message: 'OAuth tokens could not be decrypted; please reconnect.',
        })
        emailAccountsDebugLog('OAuth decrypt failure for account', account.id, err)
        next = {
          ...account,
          oauth: undefined,
          status: 'error' as const,
          lastError: 'Failed to decrypt stored credentials. Please reconnect.',
        }
      }
    }
    const withImap = decryptImapSmtpPasswords(next)
    if (
      withImap.lastError?.includes('IMAP credentials') ||
      withImap.lastError?.includes('decrypt stored IMAP')
    ) {
      recordLoadCredentialDecryptIssue(withImap.id, 'imap', withImap.lastError!)
    }
    if (withImap.lastError?.includes('SMTP credentials') || withImap.lastError?.includes('decrypt stored SMTP')) {
      recordLoadCredentialDecryptIssue(withImap.id, 'smtp', withImap.lastError!)
    }
    /** Only strict `true` means paused — clear legacy truthy garbage so resume/sync gates stay predictable. */
    return {
      ...withImap,
      ...(withImap.processingPaused === true ? { processingPaused: true } : { processingPaused: undefined }),
    }
  })

  for (const acc of loaded) {
    if (acc.provider === 'imap') {
      console.log('[IMAP-DIAG] Loaded account:', {
        id: acc.id,
        email: acc.email,
        status: acc.status,
        lastError: acc.lastError,
        hasImapPassword: !!(acc.imap?.password && String(acc.imap.password).trim().length > 0),
        imapEncrypted: acc.imap?._encrypted,
      })
    }
  }

  emailAccountsPersistenceDiagnostics.rehydrateSnapshot = {
    source: loadSource,
    rowCount: loaded.length,
  }
  emailAccountsDebugLog('loadAccounts finished; decrypt issue count:', emailAccountsPersistenceDiagnostics.credentialDecryptIssues.length)
  gmailPersistenceDebugLog('loadAccounts rehydrate', {
    source: loadSource,
    rowCount: loaded.length,
    loadState: emailAccountsPersistenceDiagnostics.load,
    decryptIssueCount: emailAccountsPersistenceDiagnostics.credentialDecryptIssues.length,
  })
  // Always-on summary: one line per account so drops are visible in plain logs without debug flags.
  for (const acc of loaded) {
    if (acc.provider === 'gmail' || acc.provider === 'microsoft365' || acc.provider === 'zoho') {
      console.log(
        `[EmailGateway] loadAccounts: ${acc.provider} account loaded — id=${acc.id} email=${acc.email} status=${acc.status}` +
          (acc.oauth ? '' : ' ⚠ oauth=undefined (decrypt failed or missing)') +
          (acc.lastError ? ` lastError="${acc.lastError}"` : ''),
      )
    }
  }
  return loaded
}

function recordLoadCredentialDecryptIssue(accountId: string, kind: 'imap' | 'smtp', message: string): void {
  emailAccountsPersistenceDiagnostics.credentialDecryptIssues.push({ accountId, kind, message })
}

function isAccountIdPresentOnDisk(accountId: string): boolean {
  try {
    const p = getAccountsPath()
    if (!fs.existsSync(p)) return false
    const raw = JSON.parse(fs.readFileSync(p, 'utf-8')) as { accounts?: { id?: string }[] }
    const arr = raw.accounts
    return Array.isArray(arr) && arr.some((a) => a?.id === accountId)
  } catch {
    return false
  }
}

/**
 * Persist accounts to disk with encryption of OAuth tokens.
 * Does **not** mutate the `accounts` array — in-memory rows keep plaintext IMAP/SMTP passwords after write.
 * @throws If the JSON file cannot be written safely (callers must roll back in-memory mutations).
 */
function persistEmailAccounts(accounts: EmailAccountConfig[]): void {
  assertExternalMailNotParked('email-accounts.json write')
  const accountsPath = getAccountsPath()
  emailAccountsPersistenceDiagnostics.accountsFilePath = accountsPath
  emailAccountsDebugLog('Saving', accounts.length, 'accounts to:', accountsPath, 'encrypt:', isSecureStorageAvailable())

  const dir = path.dirname(accountsPath)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }

  let previousDiskAccounts: EmailAccountConfig[] = []
  try {
    if (fs.existsSync(accountsPath)) {
      const raw = JSON.parse(fs.readFileSync(accountsPath, 'utf-8'))
      previousDiskAccounts = Array.isArray(raw.accounts) ? raw.accounts : []
    }
  } catch {
    /* ignore — best-effort restore source */
  }

  let encryptedAccounts: EmailAccountConfig[]
  try {
    encryptedAccounts = accounts.map((account) => {
      let next = account
      if (account.oauth) {
        next = {
          ...account,
          oauth: encryptOAuthTokens(account.oauth),
        }
      } else if (
        (account.provider === 'gmail' ||
          account.provider === 'microsoft365' ||
          account.provider === 'zoho') &&
        account.status === 'error'
      ) {
        /** Avoid wiping OAuth ciphertext after a decrypt-at-load failure (`oauth` stripped in memory). */
        const prev = previousDiskAccounts.find((a) => a.id === account.id)
        if (prev?.oauth && typeof prev.oauth === 'object') {
          next = { ...account, oauth: prev.oauth as NonNullable<EmailAccountConfig['oauth']> }
          gmailPersistenceDebugLog(
            'persistEmailAccounts: retained on-disk OAuth envelope for',
            account.id,
            '(row in error, no plaintext tokens in memory)',
          )
        }
      }
      return encryptImapSmtpPasswordsForDisk(next)
    })
  } catch (e) {
    const msg =
      e instanceof SecureStorageUnavailableError
        ? e.message
        : e instanceof Error
          ? e.message
          : String(e)
    emailAccountsDebugLog('persistEmailAccounts: secure encryption required — aborted:', msg)
    emailAccountsPersistenceDiagnostics.lastPersistOk = false
    emailAccountsPersistenceDiagnostics.lastPersistError = msg
    emailAccountsPersistenceDiagnostics.lastPersistAtMs = Date.now()
    throw new Error(
      `${e instanceof SecureStorageUnavailableError ? '[SecureStorage] ' : ''}Cannot save email accounts: ${msg}`,
    )
  }

  for (let i = 0; i < encryptedAccounts.length; i++) {
    const enc = encryptedAccounts[i]
    if (enc.provider !== 'imap') continue

    if (enc.imap) {
      const pw = enc.imap.password
      if (pw == null || String(pw).trim().length === 0) {
        console.error('[Gateway] Save snapshot has empty IMAP password; attempting restore:', enc.id, enc.email)
        const mem = accounts.find((a) => a.id === enc.id)
        const mPw = mem?.imap?.password
        if (mPw != null && String(mPw).trim().length > 0) {
          encryptedAccounts[i] = encryptImapSmtpPasswordsForDisk({
            ...enc,
            imap: { ...enc.imap, password: String(mPw), _encrypted: false },
          })
          console.warn('[Gateway] Restored in-memory IMAP password before save:', enc.id)
        } else {
          const prev = previousDiskAccounts.find((a) => a.id === enc.id)
          const prevImap = prev?.imap
          // Only a protected previous copy is reused; an unprotected one is never written again.
          if (
            prevImap?.password != null &&
            String(prevImap.password).trim().length > 0 &&
            isDiskEncryptedPasswordFlag(prevImap._encrypted)
          ) {
            encryptedAccounts[i] = {
              ...encryptedAccounts[i],
              imap: {
                host: enc.imap.host,
                port: enc.imap.port,
                security: enc.imap.security,
                username: enc.imap.username,
                password: prevImap.password,
                _encrypted: prevImap._encrypted,
              },
            }
            console.warn('[Gateway] Restored IMAP password from previous on-disk snapshot:', enc.id)
          } else {
            console.error('[Gateway] REFUSING to save account with empty IMAP password:', enc.id, enc.email)
            throw new Error(`[EmailGateway] Refusing to persist IMAP account ${enc.id}: empty password`)
          }
        }
      }
    }

    const rowForSmtp = encryptedAccounts[i]
    if (rowForSmtp.smtp) {
      const spw = rowForSmtp.smtp.password
      if (spw != null && String(spw).trim().length > 0) continue

      console.error('[Gateway] Save snapshot has empty SMTP password; attempting restore:', enc.id, enc.email)
      const mem = accounts.find((a) => a.id === enc.id)
      const msPw = mem?.smtp?.password
      if (msPw != null && String(msPw).trim().length > 0) {
        encryptedAccounts[i] = encryptImapSmtpPasswordsForDisk({
          ...encryptedAccounts[i],
          smtp: { ...rowForSmtp.smtp, password: String(msPw), _encrypted: false },
        })
        console.warn('[Gateway] Restored in-memory SMTP password before save:', enc.id)
      } else {
        const prev = previousDiskAccounts.find((a) => a.id === enc.id)
        const prevSmtp = prev?.smtp
        if (
          prevSmtp?.password != null &&
          String(prevSmtp.password).trim().length > 0 &&
          isDiskEncryptedPasswordFlag(prevSmtp._encrypted)
        ) {
          encryptedAccounts[i] = {
            ...encryptedAccounts[i],
            smtp: {
              host: rowForSmtp.smtp.host,
              port: rowForSmtp.smtp.port,
              security: rowForSmtp.smtp.security,
              username: rowForSmtp.smtp.username,
              password: prevSmtp.password,
              _encrypted: prevSmtp._encrypted,
            },
          }
          console.warn('[Gateway] Restored SMTP password from previous on-disk snapshot:', enc.id)
        } else {
          console.error('[Gateway] REFUSING to save account with empty SMTP password:', enc.id, enc.email)
          throw new Error(`[EmailGateway] Refusing to persist IMAP account ${enc.id}: empty SMTP password`)
        }
      }
    }
  }

  const json = JSON.stringify({ accounts: encryptedAccounts }, null, 2)
  const base = path.basename(accountsPath)
  const tmp = path.join(dir, `.${base}.${process.pid}.${Date.now()}.tmp`)

  try {
    backupAccountsFileIfExists()
    fs.writeFileSync(tmp, json, 'utf-8')
    if (process.platform === 'win32' && fs.existsSync(accountsPath)) {
      fs.unlinkSync(accountsPath)
    }
    fs.renameSync(tmp, accountsPath)
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    const msg = err instanceof Error ? err.message : String(err)
    emailAccountsPersistenceDiagnostics.lastPersistOk = false
    emailAccountsPersistenceDiagnostics.lastPersistError = msg
    emailAccountsPersistenceDiagnostics.lastPersistAtMs = Date.now()
    console.error('[EmailGateway] Error saving accounts:', err)
    emailAccountsDebugLog('persistEmailAccounts failed:', msg)
    throw err instanceof Error ? err : new Error(msg)
  }

  emailAccountsPersistenceDiagnostics.lastPersistOk = true
  emailAccountsPersistenceDiagnostics.lastPersistError = null
  emailAccountsPersistenceDiagnostics.lastPersistAtMs = Date.now()
  emailAccountsDebugLog('Accounts saved successfully (tokens encrypted)')
  // Always-on summary: show which OAuth providers were persisted so missing-account bugs are visible.
  const gmailRows = accounts.filter((a) => a.provider === 'gmail' || a.provider === 'microsoft365' || a.provider === 'zoho')
  if (gmailRows.length > 0) {
    console.log(
      `[EmailGateway] persistEmailAccounts: saved ${accounts.length} account(s), OAuth providers: ` +
        gmailRows.map((a) => `${a.provider}(${a.email}, status=${a.status})`).join(', '),
    )
  }
}

/**
 * Email Gateway Implementation
 */
class EmailGateway implements IEmailGateway {
  private providers: Map<string, IEmailProvider> = new Map()
  private accounts: EmailAccountConfig[] = []
  private mailboxDuplicateCollapseAttempted = false
  
  constructor() {
    if (isExternalMailParked()) {
      // EXTERNAL_MAIL_PARKED: stored accounts stay on disk untouched and unread.
      logExternalMailParked('EmailGateway account load')
      return
    }
    this.accounts = loadAccounts()
    console.log(`[EmailGateway] Loaded ${this.accounts.length} accounts`)
  }
  
  // =================================================================
  // Account Management
  // =================================================================

  /**
   * Reconnect dedupe: match by normalized email+provider, or a single empty-email
   * orphan row per provider (role-split residue before email backfill).
   */
  private findExistingMailboxAccount(
    provider: EmailAccountConfig['provider'],
    email: string,
  ): EmailAccountConfig | undefined {
    return findExistingMailboxAccountInList(this.accounts, provider, email)
  }

  /** Remove duplicate gateway rows for the same mailbox; migrate read tokens to winner. */
  private async collapseDuplicateMailboxRowsOnDisk(): Promise<void> {
    if (this.mailboxDuplicateCollapseAttempted) return
    this.mailboxDuplicateCollapseAttempted = true

    const {
      findDuplicateMailboxGroups,
      normalizeMailboxEmail,
    } = await import('./domain/mailboxAccountDedupe')
    const {
      migrateRoleScopedTokens,
      deleteRoleScopedTokens,
      hasRoleScopedTokens,
    } = await import('./roleScopedTokenStore')

    let isSandbox = false
    try {
      const { resolveConnectOAuthScopeRole } = await import('./resolveConnectOAuthScopeRole')
      isSandbox = (await resolveConnectOAuthScopeRole()) === 'read'
    } catch {
      isSandbox = false
    }

    const probe = (id: string) => ({
      read: hasRoleScopedTokens(id, 'read'),
      send: hasRoleScopedTokens(id, 'send'),
    })

    let changed = false
    for (const { winner, losers } of findDuplicateMailboxGroups(this.accounts, probe, { isSandbox })) {
      for (const loser of losers) {
        migrateRoleScopedTokens(loser.id, winner.id, 'read')
        deleteRoleScopedTokens(loser.id, 'read')
        deleteRoleScopedTokens(loser.id, 'send')
        const provider = this.providers.get(loser.id)
        if (provider) {
          await provider.disconnect().catch(() => undefined)
          this.providers.delete(loser.id)
        }
        const idx = this.accounts.findIndex((a) => a.id === loser.id)
        if (idx >= 0) {
          this.accounts.splice(idx, 1)
          changed = true
          console.log(
            `[EmailGateway] Removed duplicate mailbox row loser=${loser.id} winner=${winner.id} email=${normalizeMailboxEmail(winner.email)}`,
          )
        }
      }
    }

    if (changed) {
      try {
        persistEmailAccounts(this.accounts)
      } catch (e) {
        console.warn('[EmailGateway] collapseDuplicateMailboxRows persist failed:', e)
      }
    }
  }
  
  async listAccounts(): Promise<EmailAccountInfo[]> {
    logStartupPersistenceOnce()
    await this.collapseDuplicateMailboxRowsOnDisk()

    const { dedupeMailboxConfigsForDisplay } = await import('./domain/mailboxAccountDedupe')
    const { hasRoleScopedTokens } = await import('./roleScopedTokenStore')

    let isSandbox = false
    try {
      const { resolveConnectOAuthScopeRole } = await import('./resolveConnectOAuthScopeRole')
      isSandbox = (await resolveConnectOAuthScopeRole()) === 'read'
    } catch {
      isSandbox = false
    }

    const probe = (id: string) => ({
      read: hasRoleScopedTokens(id, 'read'),
      send: hasRoleScopedTokens(id, 'send'),
    })
    const displayConfigs = dedupeMailboxConfigsForDisplay(this.accounts, probe, { isSandbox })
    return Promise.all(displayConfigs.map((acc) => this.buildAccountInfo(acc)))
  }

  /** Last load/save/decrypt diagnostics for IPC/HTTP (not a second source of truth). */
  getPersistenceDiagnostics(): EmailAccountsPersistenceDiagnostics {
    return {
      ...emailAccountsPersistenceDiagnostics,
      accountsFilePath: getAccountsPath(),
      credentialDecryptIssues: [...emailAccountsPersistenceDiagnostics.credentialDecryptIssues],
      secureStorageAvailable: isSecureStorageAvailable(),
    }
  }
  
  async getAccount(id: string): Promise<EmailAccountInfo | null> {
    const account = this.accounts.find(a => a.id === id)
    return account ? this.buildAccountInfo(account) : null
  }

  /** Full persisted config for connect (IMAP consolidation, diagnostics). */
  getAccountConfig(id: string): EmailAccountConfig | undefined {
    return this.accounts.find((a) => a.id === id)
  }

  /**
   * Synchronous provider lookup for use in DB paths (enqueue, deletion queue).
   * Throws if the account no longer exists — callers must catch and skip / abort;
   * never default to `imap` (would mis-route Graph/Gmail API calls).
   */
  getProviderSync(id: string): string {
    const account = this.accounts.find(a => a.id === id)
    if (!account) {
      throw new Error(`Account not found: ${id}`)
    }
    return account.provider
  }
  
  async addAccount(config: Omit<EmailAccountConfig, 'id' | 'createdAt' | 'updatedAt'>): Promise<EmailAccountInfo> {
    assertExternalMailNotParked('EmailGateway.addAccount')
    const now = Date.now()
    const account: EmailAccountConfig = {
      ...config,
      id: generateId(),
      createdAt: now,
      updatedAt: now
    }
    
    // Add account first so testConnection can find it
    this.accounts.push(account)
    console.log('[EmailGateway] Added account:', account.id, account.email, account.provider)
    
    // Now test connection
    const testResult = await this.testConnection(account.id)
    if (!testResult.success) {
      console.log('[EmailGateway] Connection test failed:', testResult.error)
      account.status = 'error'
      account.lastError = testResult.error
    } else {
      console.log('[EmailGateway] Connection test successful')
      account.status = 'active'
    }

    try {
      persistEmailAccounts(this.accounts)
    } catch (e) {
      if (!isAccountIdPresentOnDisk(account.id)) {
        this.accounts.pop()
      }
      throw e
    }
    console.log('[EmailGateway] Saved', this.accounts.length, 'accounts')

    return this.toAccountInfo(account)
  }

  /**
   * UX-1 D5 — Register a sandbox read-only account in the gateway without
   * running a new OAuth flow or testConnection. The read token is already in
   * roleScopedTokenStore under role='read'. This creates the gateway row so
   * listAccounts() returns the accountId and the sync loop can call
   * runSandboxIngestionPoll({ accountId }) for it.
   *
   * Idempotent: if an account with the given id already exists, returns it
   * unchanged (accounts from the same OAuth user may re-connect after expiry).
   */
  async registerReadOnlyAccount(params: {
    accountId: string
    email: string
    provider: 'gmail' | 'microsoft365'
    displayName?: string
  }): Promise<EmailAccountInfo> {
    const existing = this.accounts.find((a) => a.id === params.accountId)
    if (existing) return this.toAccountInfo(existing)

    const now = Date.now()
    const account: EmailAccountConfig = {
      id: params.accountId,
      displayName: params.displayName || params.email || 'Read-only account',
      email: params.email,
      provider: params.provider,
      authType: 'oauth',
      folders: { monitored: ['INBOX'], inbox: 'INBOX' },
      sync: { maxAgeDays: 0, syncWindowDays: 30, maxMessagesPerPull: 500, analyzePdfs: false, batchSize: 50 },
      status: 'active',
      createdAt: now,
      updatedAt: now,
      // oauth field intentionally absent: token lives in roleScopedTokenStore role='read'
    }
    this.accounts.push(account)
    console.log('[EmailGateway] Registered read-only sandbox account:', params.accountId, params.email, params.provider)
    try {
      persistEmailAccounts(this.accounts)
    } catch (e) {
      if (!isAccountIdPresentOnDisk(params.accountId)) this.accounts.pop()
      throw e
    }
    return this.toAccountInfo(account)
  }

  /**
   * UX-2b D2 — Register a send-only host account (token lives in roleScopedTokenStore role='send').
   * Mirrors registerReadOnlyAccount; the oauth field is intentionally absent.
   */
  async registerSendOnlyAccount(params: {
    accountId: string
    email: string
    provider: 'gmail' | 'microsoft365'
    displayName?: string
  }): Promise<EmailAccountInfo> {
    const existing = this.accounts.find((a) => a.id === params.accountId)
    if (existing) return this.toAccountInfo(existing)

    const now = Date.now()
    const account: EmailAccountConfig = {
      id: params.accountId,
      displayName: params.displayName || params.email || 'Send-only account',
      email: params.email,
      provider: params.provider,
      authType: 'oauth2',
      folders: { monitored: [], inbox: 'INBOX' },
      sync: { maxAgeDays: 0, syncWindowDays: 30, maxMessagesPerPull: 0, analyzePdfs: false, batchSize: 0 },
      status: 'active',
      createdAt: now,
      updatedAt: now,
      // oauth field intentionally absent: token lives in roleScopedTokenStore role='send'
    }
    this.accounts.push(account)
    console.log('[EmailGateway] Registered send-only host account:', params.accountId, params.email, params.provider)
    try {
      persistEmailAccounts(this.accounts)
    } catch (e) {
      if (!isAccountIdPresentOnDisk(params.accountId)) this.accounts.pop()
      throw e
    }
    return this.toAccountInfo(account)
  }

  async updateAccount(id: string, updates: Partial<EmailAccountConfig>): Promise<EmailAccountInfo> {
    const index = this.accounts.findIndex(a => a.id === id)
    if (index === -1) {
      throw new Error('Account not found')
    }

    const prev = this.accounts[index]
    /** Pull nested creds out so we can merge — a bare `{ ...prev, ...updates }` replaces entire `imap`/`smtp`
     * and drops `password` whenever `updates.imap` omits it (partial spread from refactors / IPC). */
    const { imap: patchImap, smtp: patchSmtp, ...restUpdates } = updates
    const merged: EmailAccountConfig = {
      ...prev,
      ...restUpdates,
      id,
      updatedAt: Date.now(),
    }
    if (patchImap !== undefined) {
      merged.imap = prev.imap
        ? mergeImapSmtpCredentials(prev.imap as Record<string, unknown>, patchImap as Partial<Record<string, unknown>>) as
            NonNullable<EmailAccountConfig['imap']>
        : (patchImap as NonNullable<EmailAccountConfig['imap']>)
    }
    if (patchSmtp !== undefined) {
      merged.smtp = prev.smtp
        ? mergeImapSmtpCredentials(prev.smtp as Record<string, unknown>, patchSmtp as Partial<Record<string, unknown>>) as
            NonNullable<EmailAccountConfig['smtp']>
        : (patchSmtp as NonNullable<EmailAccountConfig['smtp']>)
    }

    this.accounts[index] = merged

    try {
      persistEmailAccounts(this.accounts)
    } catch (e) {
      this.accounts[index] = prev
      throw e
    }

    // Disconnect existing provider if connected
    const provider = this.providers.get(id)
    if (provider) {
      await provider.disconnect()
      this.providers.delete(id)
    }
    
    return this.toAccountInfo(this.accounts[index])
  }

  /** Merge into existing `sync` without dropping analyzePdfs / batchSize. */
  async patchAccountSyncPreferences(
    id: string,
    partial: Partial<Pick<EmailAccountConfig['sync'], 'syncWindowDays' | 'maxMessagesPerPull' | 'maxAgeDays' | 'batchSize'>>,
  ): Promise<EmailAccountInfo> {
    const account = this.accounts.find((a) => a.id === id)
    if (!account) {
      throw new Error('Account not found')
    }
    const nextSync = { ...account.sync, ...partial }
    return this.updateAccount(id, { sync: nextSync })
  }

  async setProcessingPaused(id: string, paused: boolean): Promise<EmailAccountInfo> {
    const index = this.accounts.findIndex((a) => a.id === id)
    if (index === -1) {
      throw new Error('Account not found')
    }
    const account = this.accounts[index]
    const prevPaused = account.processingPaused
    const prevUpdated = account.updatedAt
    account.processingPaused = paused === true
    if (!account.processingPaused) {
      delete (account as { processingPaused?: boolean }).processingPaused
    }
    account.updatedAt = Date.now()
    try {
      persistEmailAccounts(this.accounts)
    } catch (e) {
      if (prevPaused === true) {
        account.processingPaused = true
      } else {
        delete (account as { processingPaused?: boolean }).processingPaused
      }
      account.updatedAt = prevUpdated
      throw e
    }
    return this.toAccountInfo(account)
  }

  /** Persists Smart Sync on/off to `deleteFromProviderOnLocalDelete` (storage key unchanged). */
  async setDeleteFromProviderOnLocalDelete(
    id: string,
    enabled: boolean,
  ): Promise<EmailAccountInfo> {
    const index = this.accounts.findIndex((a) => a.id === id)
    if (index === -1) {
      throw new Error('Account not found')
    }
    const account = this.accounts[index]
    const prev = account.deleteFromProviderOnLocalDelete
    const prevUpdated = account.updatedAt
    account.deleteFromProviderOnLocalDelete = enabled === true
    if (!account.deleteFromProviderOnLocalDelete) {
      delete (account as { deleteFromProviderOnLocalDelete?: boolean }).deleteFromProviderOnLocalDelete
    }
    account.updatedAt = Date.now()
    try {
      persistEmailAccounts(this.accounts)
    } catch (e) {
      if (prev === true) {
        account.deleteFromProviderOnLocalDelete = true
      } else {
        delete (account as { deleteFromProviderOnLocalDelete?: boolean }).deleteFromProviderOnLocalDelete
      }
      account.updatedAt = prevUpdated
      throw e
    }
    return this.buildAccountInfo(account)
  }
  
  async deleteAccount(id: string, options?: { db?: unknown }): Promise<void> {
    const index = this.accounts.findIndex(a => a.id === id)
    if (index === -1) {
      throw new Error('Account not found')
    }

    // 1) Stop per-account auto-sync so no timer keeps calling syncAccountEmails(deletedId).
    stopAutoSyncLoopForAccount(id)

    // 2) Disconnect cached provider for this id only.
    const provider = this.providers.get(id)
    if (provider) {
      await provider.disconnect()
      this.providers.delete(id)
    }

    // 3) Remove gateway row + persist (rollback in-memory row on disk failure).
    const [removed] = this.accounts.splice(index, 1)
    try {
      persistEmailAccounts(this.accounts)
    } catch (e) {
      this.accounts.splice(index, 0, removed)
      throw e
    }

    // 4) Role-scoped tokens (read + send).
    try {
      const { deleteRoleScopedTokens } = await import('./roleScopedTokenStore')
      deleteRoleScopedTokens(id, 'read')
      deleteRoleScopedTokens(id, 'send')
    } catch (e) {
      console.warn('[EmailGateway] deleteAccount: role token cleanup failed:', id, e)
    }

    // 5) SQL ledger: email_sync_state + remote queue (inbox_messages retained for local history).
    const db = options?.db
    if (db) {
      try {
        purgeAccountLedgerState(db, id)
      } catch (e) {
        console.warn(
          '[EmailGateway] deleteAccount: ledger cleanup failed (gateway row already removed):',
          id,
          e,
        )
      }
    }
  }
  
  async testConnection(id: string): Promise<{ success: boolean; error?: string }> {
    assertExternalMailNotParked('EmailGateway.testConnection')
    const account = this.accounts.find(a => a.id === id)
    if (!account) {
      // For new accounts being tested before save
      return { success: false, error: 'Account not found' }
    }

    if (account.provider === 'imap') {
      try {
        assertImapCredentialsUsableForConnect(account)
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        console.error('[EmailGateway] testConnection: IMAP credentials unusable for', account.id, msg)
        return { success: false, error: msg }
      }
    }

    try {
      const provider = await this.getProvider(account)
      const result = await provider.testConnection(account)

      const prevStatus = account.status
      const prevLastError = account.lastError
      const prevUpdatedAt = account.updatedAt

      // Update account status — distinguish IMAP credential failures from generic errors
      if (result.success) {
        account.status = 'active'
        account.lastError = undefined
      } else {
        const authFail =
          account.provider === 'imap' && result.error && isLikelyEmailAuthError(result.error)
        account.status = authFail ? 'auth_error' : 'error'
        account.lastError = authFail
          ? 'Authentication failed — check credentials'
          : result.error
      }
      account.updatedAt = Date.now()
      try {
        persistEmailAccounts(this.accounts)
      } catch (persistErr) {
        account.status = prevStatus
        account.lastError = prevLastError
        account.updatedAt = prevUpdatedAt
        const pmsg = persistErr instanceof Error ? persistErr.message : String(persistErr)
        return { success: false, error: `Could not save account status: ${pmsg}` }
      }

      return result
    } catch (err: any) {
      const msg = err?.message ?? String(err)
      if (account.provider === 'imap' && isLikelyEmailAuthError(msg)) {
        const prevStatus = account.status
        const prevLastError = account.lastError
        const prevUpdatedAt = account.updatedAt
        account.status = 'auth_error'
        account.lastError = 'Authentication failed — check credentials'
        account.updatedAt = Date.now()
        try {
          persistEmailAccounts(this.accounts)
        } catch (persistErr) {
          account.status = prevStatus
          account.lastError = prevLastError
          account.updatedAt = prevUpdatedAt
          const pmsg = persistErr instanceof Error ? persistErr.message : String(persistErr)
          return { success: false, error: `Could not save account status: ${pmsg}` }
        }
      }
      return { success: false, error: msg }
    }
  }

  async getImapReconnectHints(accountId: string): Promise<ImapReconnectHints | null> {
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account || account.provider !== 'imap' || !account.imap || !account.smtp) {
      return null
    }
    const imap = account.imap
    const smtp = account.smtp
    /** Passwords may be encrypted on disk — infer “same credentials” from usernames only. */
    const smtpUseSame = imap.username === smtp.username
    const hasImapPassword =
      typeof imap.password === 'string' &&
      imap.password.length > 0 &&
      !isImapSmtpPasswordStillSealedForDisk(imap)
    const hasSmtpPassword =
      typeof smtp.password === 'string' &&
      smtp.password.length > 0 &&
      !isImapSmtpPasswordStillSealedForDisk(smtp)
    return {
      email: account.email,
      displayName: account.displayName,
      imapHost: imap.host,
      imapPort: imap.port,
      imapSecurity: imap.security,
      imapUsername: imap.username,
      smtpHost: smtp.host,
      smtpPort: smtp.port,
      smtpSecurity: smtp.security,
      smtpUseSameCredentials: smtpUseSame,
      smtpUsername: smtp.username,
      /** True when a non-empty password is in memory (passwords are never sent to the renderer). */
      hasImapPassword,
      hasSmtpPassword,
      syncWindowDays:
        typeof account.sync?.syncWindowDays === 'number' ? account.sync.syncWindowDays : undefined,
    }
  }

  async updateImapCredentials(
    accountId: string,
    creds: { imapPassword: string; smtpPassword?: string; smtpUseSameCredentials?: boolean },
  ): Promise<{ success: boolean; error?: string }> {
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account) {
      return { success: false, error: 'Account not found' }
    }
    if (account.provider !== 'imap' || !account.imap || !account.smtp) {
      return { success: false, error: 'Not a custom IMAP+SMTP account' }
    }
    const imapPw = creds.imapPassword?.trim() ?? ''
    if (!imapPw) {
      return { success: false, error: 'Password required' }
    }
    const useSame = creds.smtpUseSameCredentials !== false
    const smtpPw = useSame ? imapPw : (creds.smtpPassword?.trim() ?? '')
    if (!useSame && !smtpPw) {
      return { success: false, error: 'SMTP password required' }
    }
    /**
     * Build explicit IMAP/SMTP objects (no spread of old `imap` / `smtp`).
     * Spreading could keep stale `_encrypted: true` alongside a new plaintext password and confuse save/load.
     */
    const nextImap = {
      host: account.imap.host,
      port: account.imap.port,
      security: account.imap.security,
      username: account.imap.username,
      password: imapPw,
    }
    const nextSmtp = {
      host: account.smtp.host,
      port: account.smtp.port,
      security: account.smtp.security,
      username: account.smtp.username,
      password: useSame ? imapPw : smtpPw,
    }
    await this.updateAccount(accountId, {
      imap: nextImap,
      smtp: nextSmtp,
      status: 'active',
      lastError: undefined,
    })
    const test = await this.testConnection(accountId)
    if (!test.success) {
      return { success: false, error: test.error ?? 'Connection test failed' }
    }
    try {
      await this.forceReconnect(accountId)
    } catch (e: any) {
      console.warn('[EmailGateway] updateImapCredentials: forceReconnect after successful test:', e?.message || e)
    }
    return { success: true }
  }

  // =================================================================
  // Message Operations
  // =================================================================
  
  async listMessages(accountId: string, options?: MessageSearchOptions): Promise<SanitizedMessage[]> {
    const account = this.findAccount(accountId)
    const effectiveFolders = getFoldersForAccountOperation(account, options?.mailboxId)
    const folder = options?.folder ?? effectiveFolders.inbox

    if (account.provider === 'imap') {
      // IMAP: use ephemeral provider like testConnection does — no cache.
      // Cached IMAP providers go stale and lose this.config after disconnect.
      console.log('[IMAP-DIAG] listMessages start:', {
        accountId: account.id,
        email: account.email,
        host: account.imap?.host,
        port: account.imap?.port,
        security: account.imap?.security,
        hasPassword: !!(account.imap?.password && String(account.imap.password).trim().length > 0),
        passwordLength: String(account.imap?.password ?? '').length,
        encrypted: account.imap?._encrypted,
        folder,
      })
      assertImapCredentialsUsableForConnect(account)
      console.log('[IMAP-DIAG] Credentials check passed for:', account.id)

      const provider = await this.getProvider(account)
      const connectStart = Date.now()
      try {
        await provider.connect(account)
        console.log('[IMAP-DIAG] Connected in', Date.now() - connectStart, 'ms for:', account.id)

        const fetchStart = Date.now()
        const rawMessages = await provider.fetchMessages(folder, options)
        console.log(
          '[IMAP-DIAG] Fetched',
          rawMessages.length,
          'messages in',
          Date.now() - fetchStart,
          'ms for:',
          account.id,
        )

        console.error(
          '[IMAP-SYNC-PHASE] gateway_imap_list_done',
          JSON.stringify({
            accountId,
            folder,
            listMs: Date.now() - connectStart,
            count: rawMessages.length,
            phase: 'gateway_listMessages',
          }),
        )
        return rawMessages.map((raw) => this.sanitizeMessage(raw, accountId))
      } catch (err: any) {
        console.error('[IMAP-DIAG] FAILED after', Date.now() - connectStart, 'ms for:', account.id, {
          error: err?.message,
          code: err?.code,
          source: err?.source,
        })
        throw err
      } finally {
        try {
          await provider.disconnect()
        } catch {
          /* noop */
        }
      }
    }

    // OAuth providers: use cached provider (stable, token-refreshing)
    const provider = await this.getConnectedProvider(account)
    const rawMessages = await provider.fetchMessages(folder, options)
    return rawMessages.map((raw) => this.sanitizeMessage(raw, accountId))
  }

  async getMessage(accountId: string, messageId: string): Promise<SanitizedMessageDetail | null> {
    const account = this.findAccount(accountId)

    if (account.provider === 'imap') {
      assertImapCredentialsUsableForConnect(account)
      const provider = await this.getProvider(account)
      try {
        await provider.connect(account)
        const raw = await provider.fetchMessage(messageId)
        if (!raw) return null
        return this.sanitizeMessageDetail(raw, accountId)
      } finally {
        try {
          await provider.disconnect()
        } catch {
          /* noop */
        }
      }
    }

    const provider = await this.getConnectedProvider(account)
    const raw = await provider.fetchMessage(messageId)
    if (!raw) return null
    return this.sanitizeMessageDetail(raw, accountId)
  }
  
  async markAsRead(accountId: string, messageId: string): Promise<void> {
    const account = this.findAccount(accountId)
    const provider = await this.getConnectedProvider(account)
    await provider.markAsRead(messageId)
  }
  
  async markAsUnread(accountId: string, messageId: string): Promise<void> {
    const account = this.findAccount(accountId)
    const provider = await this.getConnectedProvider(account)
    await provider.markAsUnread(messageId)
  }
  
  async flagMessage(accountId: string, messageId: string, flagged: boolean): Promise<void> {
    const account = this.findAccount(accountId)
    const provider = await this.getConnectedProvider(account)
    await provider.setFlagged(messageId, flagged)
  }

  async deleteMessage(
    accountId: string,
    messageId: string,
    context?: OrchestratorRemoteApplyContext,
  ): Promise<void> {
    if (!isRemoteMailChangesEnabled()) {
      logHeldRemoteMailChange('gateway_delete', `${accountId}:${messageId}`, { operation: 'delete', account: accountId })
      throw new RemoteMailChangesDisabledError('gateway.deleteMessage')
    }
    const account = this.findAccount(accountId)
    const provider = await this.getConnectedProvider(account)
    if (typeof provider.deleteMessage === 'function') {
      await provider.deleteMessage(messageId, context)
    } else {
      throw new Error(`Provider ${account.provider} does not support message deletion`)
    }
  }

  /**
   * Mirror orchestrator lifecycle on the origin mailbox (best-effort).
   * Delegates to `provider.applyOrchestratorRemoteOperation` when implemented.
   */
  async applyOrchestratorRemoteOperation(
    accountId: string,
    emailMessageId: string,
    operation: OrchestratorRemoteOperation,
    context?: OrchestratorRemoteApplyContext,
  ): Promise<OrchestratorRemoteApplyResult> {
    if (!isRemoteMailChangesEnabled()) {
      logHeldRemoteMailChange('gateway_apply', `${accountId}:${emailMessageId}:${operation}`, {
        operation,
        account: accountId,
      })
      return { ok: false, error: MAIL_SAFETY_SWITCH_OFF_MESSAGE }
    }
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account) {
      return {
        ok: false,
        error: 'Account not found (disconnected or removed). Clear queue row or reconnect.',
      }
    }
    const provider = await this.getConnectedProvider(account)
    const fn = provider.applyOrchestratorRemoteOperation
    if (typeof fn !== 'function') {
      return {
        ok: false,
        error: `Provider ${account.provider} does not implement remote orchestrator mutations`,
      }
    }
    return fn.call(provider, emailMessageId, operation, context)
  }

  /**
   * Ensure a live provider session exists before draining remote orchestrator queue rows.
   * Avoids marking rows `processing` when IMAP/OAuth cannot connect (fail fast, terminal `failed`).
   *
   * **Timeout vs auth:** Uses an outer race longer than node-imap’s ~10s connect/auth timeouts so slow
   * servers (e.g. busy IMAP) are less likely to hit this cap. Handshake timeouts return a **non-auth**
   * message; real auth failures still use the “authentication” wording.
   */
  async ensureConnectedForOrchestratorOperation(
    accountId: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account) {
      return {
        ok: false,
        error: 'Account not found (disconnected or removed). Clear queue rows or reconnect.',
      }
    }
    const CONNECT_TIMEOUT_MS = 25_000
    try {
      await Promise.race([
        (async () => {
          const provider = await this.getConnectedProvider(account)
          if (typeof provider.isConnected === 'function' && !provider.isConnected()) {
            throw new Error('Not authenticated — provider session not connected.')
          }
        })(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `Connection handshake timed out after ${CONNECT_TIMEOUT_MS}ms — server or network may be slow.`,
                ),
              ),
            CONNECT_TIMEOUT_MS,
          ),
        ),
      ])
      return { ok: true }
    } catch (e: any) {
      const msg = (e?.message || String(e)).slice(0, 500)
      const handshakeTimeout =
        /connection handshake timed out|handshake timed out/i.test(msg) ||
        /\bETIMEDOUT\b/i.test(msg)
      if (handshakeTimeout) {
        return {
          ok: false,
          error: `Mail server connection timed out (${msg}). Usually network or server slowness — not necessarily a wrong password.`,
        }
      }
      return { ok: false, error: `Account authentication failed — reconnect required (${msg})` }
    }
  }

  /**
   * Drop the cached provider and open a new session (used when IMAP/webmail closes idle connections
   * mid-drain). Does not change persisted account credentials.
   *
   * **Credentials:** Uses the current in-memory `EmailAccountConfig` from `this.accounts` — the same
   * object loaded at startup (with IMAP passwords decrypted by `loadAccounts`) or updated via
   * `updateAccount` / `updateImapCredentials`. Does **not** re-read `email-accounts.json` or re-run
   * decryption; if the file changed on disk while the app is running, restart (or reconnect through UI)
   * to pick up changes.
   */
  async forceReconnect(accountId: string): Promise<void> {
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account) {
      console.warn('[EmailGateway] forceReconnect: account not found', accountId)
      return
    }
    const existing = this.providers.get(accountId)
    if (existing) {
      try {
        await existing.disconnect()
      } catch (e: any) {
        console.warn('[EmailGateway] forceReconnect: disconnect', e?.message || e)
      }
      this.providers.delete(accountId)
    }
    await this.getConnectedProvider(account)
    console.log('[EmailGateway] forceReconnect: new session for', accountId)
  }

  /**
   * True if a cached provider exists and reports connected (TCP may still be half-dead — use
   * {@link pingImapSessionWithListFolders} for a real round-trip before a drain batch).
   */
  isProviderSessionConnected(accountId: string): boolean {
    const p = this.providers.get(accountId)
    if (!p || typeof p.isConnected !== 'function') return false
    return p.isConnected()
  }

  /**
   * IMAP only: ensure session and run LIST (liveness probe). Does not force-reconnect on failure.
   * Other providers: no-op.
   */
  async pingImapSessionWithListFolders(accountId: string, timeoutMs: number = 15_000): Promise<void> {
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account || account.provider !== 'imap') return
    await Promise.race([
      (async () => {
        const provider = await this.getConnectedProvider(account)
        await provider.listFolders()
      })(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('IMAP LIST ping timed out')), timeoutMs),
      ),
    ])
  }

  /**
   * After a successful reconnect during orchestrator drain, clear UI `error` state **without**
   * disconnecting the live provider (unlike `updateAccount`, which always disconnects).
   */
  clearOrchestratorTransientAccountError(accountId: string): void {
    const index = this.accounts.findIndex((a) => a.id === accountId)
    if (index === -1) return
    const acc = this.accounts[index]
    if (acc.status !== 'error') return
    const snapshot = { ...acc }
    this.accounts[index] = {
      ...acc,
      status: 'active',
      lastError: undefined,
      updatedAt: Date.now(),
    }
    try {
      persistEmailAccounts(this.accounts)
      console.log('[EmailGateway] Cleared transient account error flag (orchestrator drain):', accountId)
    } catch (e) {
      this.accounts[index] = snapshot
      console.error('[EmailGateway] clearOrchestratorTransientAccountError: persist failed, reverted:', e)
      emailAccountsDebugLog('clearOrchestratorTransientAccountError persist failed', e)
    }
  }

  // =================================================================
  // Attachment Operations
  // =================================================================
  
  async listAttachments(accountId: string, messageId: string): Promise<AttachmentMeta[]> {
    const account = this.findAccount(accountId)
    if (account.provider === 'imap') {
      assertImapCredentialsUsableForConnect(account)
      const provider = await this.getProvider(account)
      try {
        await provider.connect(account)
        const raw = await provider.listAttachments(messageId)
        return raw.map(att => ({
          id: att.id,
          filename: att.filename,
          mimeType: att.mimeType,
          size: att.size,
          contentId: att.contentId,
          isInline: att.isInline,
          isTextExtractable: supportsTextExtraction(att.mimeType)
        }))
      } finally {
        try {
          await provider.disconnect()
        } catch {
          /* noop */
        }
      }
    }

    const provider = await this.getConnectedProvider(account)

    const raw = await provider.listAttachments(messageId)

    return raw.map(att => ({
      id: att.id,
      filename: att.filename,
      mimeType: att.mimeType,
      size: att.size,
      contentId: att.contentId,
      isInline: att.isInline,
      isTextExtractable: supportsTextExtraction(att.mimeType)
    }))
  }

  async fetchAttachmentBuffer(
    accountId: string,
    messageId: string,
    attachmentId: string,
  ): Promise<Buffer | null> {
    const account = this.findAccount(accountId)
    if (account.provider === 'imap') {
      assertImapCredentialsUsableForConnect(account)
      const provider = await this.getProvider(account)
      try {
        await provider.connect(account)
        return provider.fetchAttachment(messageId, attachmentId)
      } finally {
        try {
          await provider.disconnect()
        } catch {
          /* noop */
        }
      }
    }

    const provider = await this.getConnectedProvider(account)
    return provider.fetchAttachment(messageId, attachmentId)
  }

  async extractAttachmentText(
    accountId: string,
    messageId: string,
    attachmentId: string,
  ): Promise<ExtractedAttachmentText> {
    const account = this.findAccount(accountId)

    if (account.provider === 'imap') {
      assertImapCredentialsUsableForConnect(account)
      const provider = await this.getProvider(account)
      try {
        await provider.connect(account)
        const attachments = await provider.listAttachments(messageId)
        const attachment = attachments.find(a => a.id === attachmentId)

        if (!attachment) {
          throw new Error('Attachment not found')
        }

        if (!supportsTextExtraction(attachment.mimeType)) {
          throw new Error(`Text extraction not supported for ${attachment.mimeType}`)
        }

        const buffer = await provider.fetchAttachment(messageId, attachmentId)
        if (!buffer) {
          throw new Error('Could not fetch attachment content')
        }

        if (isPdfFile(attachment.mimeType, attachment.filename)) {
          const result = await extractPdfText(buffer)
          return {
            attachmentId,
            text: result.text,
            pageCount: result.pageCount,
            warnings: result.warnings,
          }
        }

        if (
          attachment.mimeType.startsWith('text/') ||
          attachment.mimeType === 'application/json' ||
          attachment.mimeType === 'application/vnd.beap+json'
        ) {
          return {
            attachmentId,
            text: buffer.toString('utf-8'),
          }
        }

        throw new Error(`Unsupported file type: ${attachment.mimeType}`)
      } finally {
        try {
          await provider.disconnect()
        } catch {
          /* noop */
        }
      }
    }

    const provider = await this.getConnectedProvider(account)

    const attachments = await provider.listAttachments(messageId)
    const attachment = attachments.find(a => a.id === attachmentId)

    if (!attachment) {
      throw new Error('Attachment not found')
    }

    if (!supportsTextExtraction(attachment.mimeType)) {
      throw new Error(`Text extraction not supported for ${attachment.mimeType}`)
    }

    const buffer = await provider.fetchAttachment(messageId, attachmentId)
    if (!buffer) {
      throw new Error('Could not fetch attachment content')
    }

    if (isPdfFile(attachment.mimeType, attachment.filename)) {
      const result = await extractPdfText(buffer)
      return {
        attachmentId,
        text: result.text,
        pageCount: result.pageCount,
        warnings: result.warnings,
      }
    }

    if (
      attachment.mimeType.startsWith('text/') ||
      attachment.mimeType === 'application/json' ||
      attachment.mimeType === 'application/vnd.beap+json'
    ) {
      return {
        attachmentId,
        text: buffer.toString('utf-8'),
      }
    }

    throw new Error(`Unsupported file type: ${attachment.mimeType}`)
  }
  
  // =================================================================
  // Send Operations
  // =================================================================
  
  async sendReply(
    accountId: string, 
    messageId: string, 
    payload: Omit<SendEmailPayload, 'inReplyTo' | 'references'>
  ): Promise<SendResult> {
    assertExternalMailNotParked('EmailGateway.sendReply')
    const account = this.findAccount(accountId)
    const provider = await this.getConnectedProvider(account)
    
    // Get original message for threading
    const original = await provider.fetchMessage(messageId)
    if (!original) {
      return { success: false, error: 'Original message not found' }
    }
    
    const fullPayload: SendEmailPayload = {
      ...payload,
      inReplyTo: original.headers?.messageId,
      references: [
        ...(original.headers?.references || []),
        original.headers?.messageId
      ].filter(Boolean) as string[]
    }
    
    return provider.sendEmail(fullPayload)
  }
  
  async sendEmail(accountId: string, payload: SendEmailPayload): Promise<SendResult> {
    assertExternalMailNotParked('EmailGateway.sendEmail')
    const account = this.findAccount(accountId)

    // ── UX-2b D3: send-role token bridge ──────────────────────────────────────
    // A2 send-only accounts (created via email:connectSendAccount / connectSendClient)
    // have no account.oauth — their token lives in roleScopedTokenStore role='send'.
    // Mirror the sandboxEmailFetch.ts read bridge: create a fresh provider, inject
    // the send token as a synthetic oauth config, and persist refreshes back to the
    // role store (not to account.oauth / persistEmailAccounts).
    // Existing bundled accounts (account.oauth present) are untouched.
    if (!account.oauth && (account.provider === 'gmail' || account.provider === 'microsoft365')) {
      const { loadRoleScopedTokens, saveRoleScopedTokens } = await import('./roleScopedTokenStore')
      const roleRecord = loadRoleScopedTokens(accountId, 'send')
      if (roleRecord) {
        const { GmailProvider } = await import('./providers/gmail')
        const { OutlookProvider } = await import('./providers/outlook')
        const sendProvider = account.provider === 'gmail' ? new GmailProvider() : new OutlookProvider()

        const syntheticConfig: EmailAccountConfig = {
          ...account,
          oauth: {
            accessToken: roleRecord.tokens.accessToken,
            refreshToken: roleRecord.tokens.refreshToken,
            expiresAt: roleRecord.tokens.expiresAt,
            scope: roleRecord.tokens.scope ?? roleRecord.grantedScope ?? '',
            oauthClientId: roleRecord.tokens.oauthClientId,
            gmailRefreshUsesSecret: roleRecord.tokens.gmailRefreshUsesSecret,
            gmailOAuthClientSecret: roleRecord.tokens.gmailOAuthClientSecret,
          },
        }

        // Token refresh writes back to roleScopedTokenStore role='send', NOT to
        // persistEmailAccounts — the gateway row intentionally has no oauth field.
        if ('onTokenRefresh' in sendProvider) {
          ;(sendProvider as any).onTokenRefresh = (newTokens: {
            accessToken: string
            refreshToken: string
            expiresAt: number
          }) => {
            const current = loadRoleScopedTokens(accountId, 'send')
            saveRoleScopedTokens(
              accountId,
              'send',
              {
                ...(current?.tokens ?? {}),
                accessToken: newTokens.accessToken,
                refreshToken: newTokens.refreshToken,
                expiresAt: newTokens.expiresAt,
              },
              { clientId: current?.clientId, grantedScope: current?.grantedScope },
            )
            console.log(`[EmailGateway] send-role token refreshed for accountId=${accountId}`)
          }
        }

        await sendProvider.connect(syntheticConfig)
        return sendProvider.sendEmail(payload)
      }
      // No role='send' token — fall through to default; provider.connect will
      // throw "requires OAuth authentication", which is the correct error signal.
    }
    // ─────────────────────────────────────────────────────────────────────────

    const provider = await this.getConnectedProvider(account)
    return provider.sendEmail(payload)
  }
  
  // =================================================================
  // Sync Operations
  // =================================================================
  
  async syncAccount(accountId: string): Promise<SyncStatus> {
    const account = this.findAccount(accountId)

    try {
      const provider = await this.getConnectedProvider(account)

      const testResult = await provider.testConnection(account)

      const prevStatus = account.status
      const prevLastSync = account.lastSyncAt
      const prevErr = account.lastError

      if (testResult.success) {
        account.status = 'active'
        account.lastSyncAt = Date.now()
        account.lastError = undefined
      } else {
        account.status = 'error'
        account.lastError = testResult.error
      }

      try {
        persistEmailAccounts(this.accounts)
      } catch (persistErr) {
        account.status = prevStatus
        account.lastSyncAt = prevLastSync
        account.lastError = prevErr
        const pmsg = persistErr instanceof Error ? persistErr.message : String(persistErr)
        return {
          accountId,
          status: 'error',
          lastSyncAt: account.lastSyncAt,
          error: `Could not save sync state: ${pmsg}`,
        }
      }

      return {
        accountId,
        status: testResult.success ? 'idle' : 'error',
        lastSyncAt: account.lastSyncAt,
        error: account.lastError,
      }
    } catch (err: any) {
      const prevStatus = account.status
      const prevLastSync = account.lastSyncAt
      const prevErr = account.lastError
      account.status = 'error'
      account.lastError = err.message
      try {
        persistEmailAccounts(this.accounts)
      } catch (persistErr) {
        account.status = prevStatus
        account.lastSyncAt = prevLastSync
        account.lastError = prevErr
        const pmsg = persistErr instanceof Error ? persistErr.message : String(persistErr)
        return {
          accountId,
          status: 'error',
          error: `Could not save sync state: ${pmsg}`,
        }
      }

      return {
        accountId,
        status: 'error',
        error: err.message,
      }
    }
  }
  
  async getSyncStatus(accountId: string): Promise<SyncStatus> {
    const account = this.findAccount(accountId)
    
    return {
      accountId,
      status: account.status === 'active' ? 'idle' : 'error',
      lastSyncAt: account.lastSyncAt,
      error: account.lastError
    }
  }
  
  // =================================================================
  // OAuth Helpers
  // =================================================================
  
  getOAuthUrl(_provider: 'gmail' | 'microsoft365'): string {
    // This is handled by the provider's startOAuthFlow method
    throw new Error('Use startOAuthFlow instead')
  }
  
  async handleOAuthCallback(
    _provider: 'gmail' | 'microsoft365', 
    _code: string
  ): Promise<EmailAccountInfo> {
    // This is handled by the provider's startOAuthFlow method
    throw new Error('Use provider.startOAuthFlow instead')
  }
  
  /**
   * Sandbox-role connect: read-only OAuth scopes, token in roleScopedTokenStore,
   * gateway row via registerReadOnlyAccount (status active, no account.oauth).
   */
  private async connectRoleScopedOAuthAccount(
    provider: 'gmail' | 'microsoft365',
    displayName?: string,
    gmailOptions?: { gmailOAuthCredentialSource?: GmailOAuthCredentialSource },
  ): Promise<EmailAccountInfo> {
    assertExternalMailNotParked('EmailGateway.connect')
    const { scopeSetCanSend, resolveOAuthScopes } = await import('./oauthScopes')
    const planned = resolveOAuthScopes(provider, 'read')
    if (scopeSetCanSend([...planned])) {
      throw new Error(`Read connect would request send scope for provider=${provider}`)
    }

    const { saveRoleScopedTokens } = await import('./roleScopedTokenStore')
    const { randomUUID } = await import('crypto')

    let email = ''
    let oauth: NonNullable<EmailAccountConfig['oauth']>

    if (provider === 'gmail') {
      const credentialSource =
        gmailOptions?.gmailOAuthCredentialSource ?? defaultGmailOAuthCredentialSource()
      const resolved = await resolveGmailOAuthForConnect(credentialSource)
      oauth = await gmailProvider.startOAuthFlow(undefined, resolved, 'read')
      email = await gmailProvider.fetchProfileEmailAddress(oauth)
    } else {
      const r = await outlookProvider.startOAuthFlow('read')
      if (!r.oauth) throw new Error('Outlook OAuth produced no tokens')
      oauth = r.oauth
      email = r.email
    }

    if (!oauth.accessToken) {
      throw new Error(`Role-scoped OAuth produced no tokens (provider=${provider})`)
    }

    const grantedScopes = (oauth.scope ?? '').split(/\s+/).filter(Boolean)
    if (grantedScopes.length > 0 && scopeSetCanSend(grantedScopes)) {
      throw new Error('Read consent returned a SEND scope — refusing to store')
    }

    const norm = (email || '').trim().toLowerCase()
    const existing = this.findExistingMailboxAccount(provider, email || '')
    const accountId = existing?.id ?? randomUUID()

    saveRoleScopedTokens(
      accountId,
      'read',
      {
        accessToken: oauth.accessToken,
        refreshToken: oauth.refreshToken,
        expiresAt: oauth.expiresAt,
        scope: oauth.scope,
        oauthClientId: oauth.oauthClientId,
        gmailRefreshUsesSecret: oauth.gmailRefreshUsesSecret,
        gmailOAuthClientSecret: oauth.gmailOAuthClientSecret,
      },
      { clientId: oauth.oauthClientId, grantedScope: oauth.scope },
    )

    if (existing) {
      await this.updateAccount(existing.id, {
        email: email || existing.email,
        displayName: (displayName && displayName.trim()) || existing.displayName,
        lastError: undefined,
        status: 'active',
      })
      const row = this.accounts.find((a) => a.id === existing.id)
      if (!row) throw new Error('Account disappeared during read-scoped reconnect')
      return this.toAccountInfo(row)
    }

    return this.registerReadOnlyAccount({
      accountId,
      email: email || '',
      provider,
      displayName,
    })
  }

  /**
   * Start Gmail OAuth flow and create account
   */
  async connectGmailAccount(
    displayName?: string,
    syncWindowDays?: number,
    options?: { gmailOAuthCredentialSource?: GmailOAuthCredentialSource },
  ): Promise<EmailAccountInfo> {
    assertExternalMailNotParked('EmailGateway.connect')
    const { resolveConnectOAuthScopeRole } = await import('./resolveConnectOAuthScopeRole')
    if ((await resolveConnectOAuthScopeRole()) === 'read') {
      return this.connectRoleScopedOAuthAccount('gmail', displayName, options)
    }

    const credentialSource =
      options?.gmailOAuthCredentialSource ?? defaultGmailOAuthCredentialSource()
    const resolved = await resolveGmailOAuthForConnect(credentialSource)
    const br = resolved.builtinClientResolution
    logOAuthDiagnostic('gmail_connect_resolved', {
      gmailOAuthCredentialSource: credentialSource,
      credentialSourceExplicit: options?.gmailOAuthCredentialSource != null,
      authMode: resolved.authMode,
      resolution: resolved.resolution,
      clientId: resolved.clientId,
      usesDeveloperStoredClient: resolved.resolution !== 'builtin',
      hasClientSecret: !!(resolved.clientSecret && String(resolved.clientSecret).trim()),
      ...(br
        ? {
            builtinSourceKind: br.sourceKind,
            builtinSourceName: br.sourceName,
            builtinSourcePathBasename: br.sourcePath ? path.basename(br.sourcePath) : null,
            builtinFromBuildTimeInline: br.fromBuildTimeInline,
            builtinFromPackagedResourceFile: br.fromPackagedResourceFile,
          }
        : {}),
    })
    const tokens = await gmailProvider.startOAuthFlow(undefined, resolved)
    console.log('[OAUTH] Token exchange succeeded, proceeding to Gmail API verification...')
    const secretFromTokens =
      typeof tokens.gmailOAuthClientSecret === 'string' && tokens.gmailOAuthClientSecret.trim()
        ? tokens.gmailOAuthClientSecret.trim()
        : undefined
    const secretFromResolved =
      resolved.clientSecret && String(resolved.clientSecret).trim()
        ? String(resolved.clientSecret).trim()
        : undefined
    const gmailOAuthClientSecretToStore = secretFromTokens ?? secretFromResolved
    const oauth: NonNullable<EmailAccountConfig['oauth']> = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scope: typeof tokens.scope === 'string' ? tokens.scope : '',
      oauthClientId: resolved.clientId,
      gmailRefreshUsesSecret: resolved.authMode === 'legacy_secret',
      ...(gmailOAuthClientSecretToStore ? { gmailOAuthClientSecret: gmailOAuthClientSecretToStore } : {}),
    }

    /** `GET /gmail/v1/users/me/profile` — must not leave account.email empty in UI / dedupe. */
    const emailFromProfile = await gmailProvider.fetchProfileEmailAddress(oauth)
    const norm = (emailFromProfile || '').trim().toLowerCase()
    const existing = norm
      ? this.accounts.find(
          (a) => a.provider === 'gmail' && (a.email || '').trim().toLowerCase() === norm,
        )
      : undefined

    if (existing) {
      gmailPersistenceDebugLog('connectGmailAccount: updating existing Gmail row', existing.id, norm)
      await this.updateAccount(existing.id, {
        oauth,
        email: emailFromProfile,
        displayName: (displayName && displayName.trim()) || existing.displayName,
        lastError: undefined,
        status: 'active',
      })
      await this.testConnection(existing.id)
      const row = this.accounts.find((a) => a.id === existing.id)
      if (!row) throw new Error('Gmail account disappeared during reconnect')
      return this.toAccountInfo(row)
    }

    // Create account config
    const account: Omit<EmailAccountConfig, 'id' | 'createdAt' | 'updatedAt'> = {
      displayName: displayName || 'Gmail Account',
      email: emailFromProfile,
      provider: 'gmail',
      authType: 'oauth2',
      oauth,
      folders: {
        monitored: ['INBOX'],
        inbox: 'INBOX',
        sent: 'SENT'
      },
      sync: newAccountSyncBlock(syncWindowDays),
      status: 'active'
    }

    return this.addAccount(account)
  }
  
  /**
   * Start Outlook/Microsoft 365 OAuth flow and create account
   */
  async connectOutlookAccount(displayName?: string, syncWindowDays?: number): Promise<EmailAccountInfo> {
    assertExternalMailNotParked('EmailGateway.connect')
    const { resolveConnectOAuthScopeRole } = await import('./resolveConnectOAuthScopeRole')
    if ((await resolveConnectOAuthScopeRole()) === 'read') {
      return this.connectRoleScopedOAuthAccount('microsoft365', displayName)
    }

    const { oauth, email } = await outlookProvider.startOAuthFlow()
    const norm = (email || '').trim().toLowerCase()
    const existing = norm
      ? this.accounts.find(
          (a) =>
            a.provider === 'microsoft365' && (a.email || '').trim().toLowerCase() === norm,
        )
      : undefined

    if (existing) {
      gmailPersistenceDebugLog('connectOutlookAccount: updating existing Microsoft 365 row', existing.id, norm)
      await this.updateAccount(existing.id, {
        oauth,
        email: email || existing.email,
        displayName: (displayName && displayName.trim()) || existing.displayName,
        lastError: undefined,
        status: 'active',
      })
      await this.testConnection(existing.id)
      const row = this.accounts.find((a) => a.id === existing.id)
      if (!row) throw new Error('Outlook account disappeared during reconnect')
      return this.toAccountInfo(row)
    }

    const account: Omit<EmailAccountConfig, 'id' | 'createdAt' | 'updatedAt'> = {
      displayName: displayName || 'Outlook Account',
      email: email,
      provider: 'microsoft365',
      authType: 'oauth2',
      oauth,
      folders: {
        monitored: ['inbox'],
        inbox: 'inbox',
        sent: 'sentitems'
      },
      sync: newAccountSyncBlock(syncWindowDays),
      status: 'active'
    }

    return this.addAccount(account)
  }

  /**
   * Zoho Mail OAuth — same Smart Sync defaults as other API providers (30d / 500).
   */
  async connectZohoAccount(displayName?: string, syncWindowDays?: number): Promise<EmailAccountInfo> {
    assertExternalMailNotParked('EmailGateway.connect')
    const { oauth, email, folders, zohoDatacenter } = await zohoProvider.startOAuthFlow()
    const norm = (email || '').trim().toLowerCase()
    /** Dedupe only when Zoho returned a primary address; empty email would be ambiguous across accounts. */
    const existing = norm
      ? this.accounts.find((a) => a.provider === 'zoho' && (a.email || '').trim().toLowerCase() === norm)
      : undefined

    if (existing) {
      gmailPersistenceDebugLog('connectZohoAccount: updating existing Zoho row', existing.id, norm)
      await this.updateAccount(existing.id, {
        oauth,
        email: email || existing.email,
        zohoDatacenter,
        folders,
        displayName: (displayName && displayName.trim()) || existing.displayName,
        lastError: undefined,
        status: 'active',
      })
      await this.testConnection(existing.id)
      const row = this.accounts.find((a) => a.id === existing.id)
      if (!row) throw new Error('Zoho account disappeared during reconnect')
      return this.toAccountInfo(row)
    }

    const account: Omit<EmailAccountConfig, 'id' | 'createdAt' | 'updatedAt'> = {
      displayName: displayName || 'Zoho Mail',
      email: email || '',
      provider: 'zoho',
      authType: 'oauth2',
      oauth,
      zohoDatacenter,
      folders,
      sync: newAccountSyncBlock(syncWindowDays),
      status: 'active',
    }
    return this.addAccount(account)
  }
  
  /**
   * Connect IMAP (and optional SMTP) — legacy / API path. Prefer {@link connectCustomImapSmtpAccount}
   * for the full inbox+send setup (required IMAP + SMTP with separate security).
   */
  async connectImapAccount(config: {
    displayName: string
    email: string
    host: string
    port: number
    username: string
    password: string
    security: 'ssl' | 'starttls' | 'none'
    smtpHost?: string
    smtpPort?: number
    /** When SMTP is set, defaults to `security` if omitted. */
    smtpSecurity?: 'ssl' | 'starttls' | 'none'
    smtpUsername?: string
    smtpPassword?: string
    syncWindowDays?: number
  }): Promise<EmailAccountInfo> {
    assertExternalMailNotParked('EmailGateway.connect')
    // Create account config for IMAP
    const imapSecurity = normalizeSecurityMode(config.security, 'ssl')
    const smtpSecurityNorm = normalizeSecurityMode(config.smtpSecurity ?? config.security, imapSecurity)
    const account: Omit<EmailAccountConfig, 'id' | 'createdAt' | 'updatedAt'> = {
      displayName: config.displayName || config.email,
      email: config.email,
      provider: 'imap',
      authType: 'password',
      imap: {
        host: config.host,
        port: config.port,
        security: imapSecurity,
        username: config.username,
        password: config.password
      },
      smtp: config.smtpHost ? {
        host: config.smtpHost,
        port: config.smtpPort || 587,
        security: smtpSecurityNorm,
        username: config.smtpUsername ?? config.username,
        password: config.smtpPassword ?? config.password
      } : undefined,
      folders: {
        monitored: ['INBOX', 'Spam'],
        inbox: 'INBOX',
        sent: 'Sent'
      },
      sync: newAccountSyncBlock(config.syncWindowDays),
      status: 'active'
    }
    
    // Add account and test connection
    const addedAccount = await this.addAccount(account)
    
    // Test the connection
    const testResult = await this.testConnection(addedAccount.id)
    if (!testResult.success) {
      // Delete the account if connection fails
      await this.deleteAccount(addedAccount.id)
      throw new Error(`Connection failed: ${testResult.error}`)
    }
    
    return addedAccount
  }

  /**
   * Custom provider: inbound IMAP + outbound SMTP (both required). Runs separate connection tests
   * before persisting; passwords are sealed via the same disk encryption path as other accounts.
   */
  async connectCustomImapSmtpAccount(payload: CustomImapSmtpConnectPayload): Promise<EmailAccountInfo> {
    assertExternalMailNotParked('EmailGateway.connect')
    validateCustomImapSmtpPayload(payload)
    /** Wizard / preload always send a number; normalize for API callers that omit the field. */
    const connectSyncWindowDays = normalizeNewAccountSyncWindowDays(payload.syncWindowDays)
    const email = payload.email.trim()
    const imapUser = (payload.imapUsername?.trim() || email).trim()
    const imapPass = payload.imapPassword.trim()
    const smtpUser = payload.smtpUseSameCredentials
      ? imapUser
      : (payload.smtpUsername?.trim() || '')
    const smtpPass = payload.smtpUseSameCredentials
      ? imapPass
      : (payload.smtpPassword?.trim() || '')
    if (!smtpUser) {
      throw new Error('SMTP username is missing.')
    }
    if (!smtpPass) {
      throw new Error('SMTP password is missing.')
    }

    const imapSecurity = normalizeSecurityMode(payload.imapSecurity, 'ssl')
    const smtpSecurity = normalizeSecurityMode(payload.smtpSecurity, 'starttls')

    const now = Date.now()
    const orchRemote = orchestratorRemoteFromImapLifecycleFields(payload)
    const draft: EmailAccountConfig = {
      id: '__custom_connect_probe__',
      displayName: (payload.displayName?.trim() || email),
      email,
      provider: 'imap',
      authType: 'password',
      imap: {
        host: payload.imapHost.trim(),
        port: payload.imapPort,
        security: imapSecurity,
        username: imapUser,
        password: imapPass
      },
      smtp: {
        host: payload.smtpHost.trim(),
        port: payload.smtpPort,
        security: smtpSecurity,
        username: smtpUser,
        password: smtpPass
      },
      folders: {
        monitored: ['INBOX', 'Spam'],
        inbox: 'INBOX',
        sent: 'Sent'
      },
      sync: newAccountSyncBlock(connectSyncWindowDays),
      status: 'active',
      createdAt: now,
      updatedAt: now,
      ...(orchRemote ? { orchestratorRemote: orchRemote } : {})
    }

    /**
     * Probe on a **copy** of `imap`/`smtp` so `ImapProvider.connect` (`this.config = config`) never aliases
     * the object we will persist; also re-apply passwords from the wizard payload on the saved row so they
     * cannot be cleared by any probe-side mutation.
     */
    const probeDraft: EmailAccountConfig = {
      ...draft,
      imap: { ...draft.imap! },
      smtp: draft.smtp ? { ...draft.smtp } : undefined,
    }

    /** Ephemeral probe only — never added to `this.providers`; first sync uses a new cached provider. */
    const imapProbe = new ImapProvider()
    const imapTest = await imapProbe.testConnection(probeDraft)
    if (!imapTest.success) {
      throw new Error(
        `IMAP check failed: ${imapTest.error || 'Could not connect or log in.'} Check IMAP host, port, security (SSL/TLS on 993 vs STARTTLS on 143), username, and password or app password.`
      )
    }

    const smtpTest = await ImapProvider.testSmtpConnection(probeDraft)
    if (!smtpTest.success) {
      throw new Error(
        `SMTP check failed: ${smtpTest.error || 'Could not connect or authenticate.'} IMAP succeeded. Verify SMTP host, port (often 587 + STARTTLS or 465 + SSL), security mode, and credentials.`
      )
    }

    const account: EmailAccountConfig = {
      ...draft,
      id: generateId(),
      createdAt: now,
      updatedAt: now,
      imap: { ...draft.imap!, password: imapPass },
      smtp: draft.smtp ? { ...draft.smtp, password: smtpPass } : undefined,
    }
    this.accounts.push(account)
    console.error('[PERSIST-CHECK] About to save IMAP account:', {
      id: account.id,
      hasImapPassword: !!account.imap?.password,
      imapPasswordLength: account.imap?.password?.length ?? 0,
    })
    try {
      persistEmailAccounts(this.accounts)
    } catch (e) {
      this.accounts.pop()
      throw e
    }

    const saved = this.accounts.find((a) => a.id === account.id)
    if (saved?.provider === 'imap' && (!saved.imap?.password || String(saved.imap.password).trim() === '')) {
      console.error('[CRITICAL] IMAP password was lost during save — restoring from connect payload')
      if (saved.imap) {
        saved.imap.password = imapPass
        if (saved.smtp) saved.smtp.password = smtpPass
      }
      try {
        persistEmailAccounts(this.accounts)
      } catch (e) {
        console.error('[EmailGateway] Second persist after IMAP password restore failed:', e)
        throw e
      }
    }

    console.log('[EmailGateway] Custom IMAP+SMTP account saved:', account.id, account.email)
    return this.toAccountInfo(account)
  }

  /**
   * LIST lifecycle-related mailboxes and try CREATE when missing (IMAP only).
   */
  async validateImapLifecycleRemote(
    accountId: string,
  ): Promise<
    { ok: true; result: ImapLifecycleValidationResult } | { ok: false; error: string }
  > {
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account) {
      return { ok: false, error: 'Account not found' }
    }
    if (account.provider !== 'imap') {
      return { ok: false, error: 'Only IMAP accounts support lifecycle mailbox validation.' }
    }
    try {
      assertImapCredentialsUsableForConnect(account)
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      return { ok: false, error: msg }
    }
    const p = new ImapProvider()
    try {
      await p.connect(account)
      const result = await p.validateLifecycleRemoteBoxes()
      return { ok: true, result }
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) }
    } finally {
      try {
        await p.disconnect()
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * IMAP Pull: resolve `INBOX`/`Spam` labels to LIST paths, add Junk if discoverable, add direct INBOX.* children
   * (excluding lifecycle / legacy / standard anchors). Ephemeral IMAP session (same pattern as testConnection).
   */
  async resolveImapPullFoldersExpanded(accountId: string, baseLabels: string[]): Promise<string[]> {
    const account = this.accounts.find((a) => a.id === accountId)
    const fallback = baseLabels.length > 0 ? baseLabels : ['INBOX']
    if (!account || account.provider !== 'imap') return fallback

    try {
      assertImapCredentialsUsableForConnect(account)
    } catch {
      return fallback
    }
    const provider = await this.getProvider(account)
    try {
      await provider.connect(account)
      const expand = (provider as any).expandPullFoldersForSync
      if (typeof expand === 'function') {
        const expanded = await expand.call(provider, baseLabels.length > 0 ? baseLabels : ['INBOX'])
        return expanded.length > 0 ? expanded : fallback
      }
    } catch (e: any) {
      console.warn('[EmailGateway] resolveImapPullFoldersExpanded failed:', e?.message)
    } finally {
      try {
        await provider.disconnect()
      } catch {
        /* noop */
      }
    }
    return fallback
  }

  /**
   * Before IMAP drain: LIST + CREATE missing canonical lifecycle folders (Archive, Pending *, Urgent, Trash).
   * Uses the live session — do not disconnect.
   */
  async ensureImapLifecycleFoldersForDrain(accountId: string): Promise<ImapLifecycleValidationResult> {
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account || account.provider !== 'imap') {
      return { ok: true, entries: [] }
    }
    const provider = await this.getConnectedProvider(account)
    const fn = (provider as ImapProvider).validateLifecycleRemoteBoxes
    if (typeof fn !== 'function') {
      return {
        ok: false,
        entries: [
          {
            role: 'archive',
            mailbox: '',
            exists: false,
            error: 'IMAP provider does not support lifecycle validation',
          },
        ],
      }
    }
    return await fn.call(provider)
  }

  /**
   * Read-only remote folder list + STATUS counts + whether canonical lifecycle names exist (exact match; legacy ignored).
   */
  async verifyImapRemoteFolders(
    accountId: string,
  ): Promise<
    | {
        ok: true
        data: Awaited<ReturnType<ImapProvider['debugListRemoteMailboxesWithStatus']>>
      }
    | { ok: false; error: string }
  > {
    const account = this.accounts.find((a) => a.id === accountId)
    if (!account) {
      return { ok: false, error: 'Account not found' }
    }
    if (account.provider !== 'imap') {
      return { ok: false, error: 'Only IMAP accounts support remote folder verify.' }
    }
    try {
      const provider = await this.getConnectedProvider(account)
      const fn = (provider as ImapProvider).debugListRemoteMailboxesWithStatus
      if (typeof fn !== 'function') {
        return { ok: false, error: 'Provider does not support remote folder verify.' }
      }
      const data = await fn.call(provider)
      return { ok: true, data }
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) }
    }
  }
  
  // =================================================================
  // Private Helpers
  // =================================================================
  
  private findAccount(id: string): EmailAccountConfig {
    const account = this.accounts.find(a => a.id === id)
    if (!account) {
      throw new Error('Account not found')
    }
    return account
  }
  
  private async getProvider(account: EmailAccountConfig): Promise<IEmailProvider> {
    assertExternalMailNotParked('EmailGateway provider')
    switch (account.provider) {
      case 'gmail':
        return new GmailProvider()
      case 'microsoft365':
        return new OutlookProvider()
      case 'zoho':
        return new ZohoProvider()
      case 'imap':
        return new ImapProvider()
      default:
        throw new Error(`Unknown provider: ${account.provider}`)
    }
  }
  
  /**
   * Return a live provider for `account.id`, creating and connecting via `provider.connect(account)` if needed.
   *
   * **Config source:** The `account` object must be the in-memory row from `this.accounts` (normally
   * plaintext IMAP/SMTP after successful `loadAccounts()`; if decrypt failed, row may still be sealed — see
   * `assertImapCredentialsUsableForConnect`). This method does **not** reload
   * accounts from disk; `persistEmailAccounts()` only writes ciphertext to JSON and does not mutate `this.accounts`.
   */
  private async getConnectedProvider(account: EmailAccountConfig): Promise<IEmailProvider> {
    assertExternalMailNotParked('EmailGateway provider connect')
    if (account.provider === 'imap') {
      try {
        assertImapCredentialsUsableForConnect(account)
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        console.error('[EmailGateway] IMAP credentials unusable — refusing connect for account', account.id, msg)
        throw e instanceof Error ? e : new Error(msg)
      }
    }

    let provider = this.providers.get(account.id)

    if (provider && account.provider === 'imap') {
      if (!provider.isConnected()) {
        try {
          await provider.disconnect()
        } catch {
          /* noop */
        }
        this.providers.delete(account.id)
        provider = undefined
      }
    }

    if (!provider) {
      provider = await this.getProvider(account)
      
      // Set up token refresh callback to persist new tokens
      if ('onTokenRefresh' in provider) {
        (provider as any).onTokenRefresh = (newTokens: {
          accessToken: string
          refreshToken: string
          expiresAt: number
        }) => {
          emailAccountsDebugLog('Token refreshed for account:', account.id)
          const prevOauth = account.oauth ? { ...account.oauth } : undefined
          const prevUpdated = account.updatedAt
          account.oauth = {
            ...account.oauth!,
            accessToken: newTokens.accessToken,
            refreshToken: newTokens.refreshToken,
            expiresAt: newTokens.expiresAt,
          }
          account.updatedAt = Date.now()
          try {
            persistEmailAccounts(this.accounts)
            emailAccountsDebugLog('New tokens persisted for', account.id)
          } catch (e) {
            if (prevOauth) account.oauth = prevOauth
            account.updatedAt = prevUpdated
            console.error('[EmailGateway] Token refresh persist failed (reverted in memory):', e)
            emailAccountsDebugLog('Token refresh persist failed', e)
          }
        }
      }

      emailDebugLog('[IMAP-DEBUG] connect attempt:', {
        provider: account.provider,
        host: account.imap?.host,
        port: account.imap?.port,
        security: account.imap?.security,
        username: account.imap?.username,
        hasPassword: !!account.imap?.password,
        encrypted: account.imap?._encrypted,
      })
      await provider.connect(account)
      if (account.provider === 'imap') {
        console.log('[IMAP-PULL-TRACE] provider connected, isConnected:', provider.isConnected())
      }
      this.providers.set(account.id, provider)
    } else if (!provider.isConnected()) {
      emailDebugLog('[IMAP-DEBUG] connect attempt:', {
        provider: account.provider,
        host: account.imap?.host,
        port: account.imap?.port,
        security: account.imap?.security,
        username: account.imap?.username,
        hasPassword: !!account.imap?.password,
        encrypted: account.imap?._encrypted,
      })
      await provider.connect(account)
      if (account.provider === 'imap') {
        console.log('[IMAP-PULL-TRACE] provider connected, isConnected:', provider.isConnected())
      }
    }
    
    return provider
  }
  
  private async buildAccountInfo(account: EmailAccountConfig): Promise<EmailAccountInfo> {
    const info = this.toAccountInfo(account)
    try {
      const { assessOriginDeleteCapability } = await import('./originMailboxDeleteCapability')
      const cap = await assessOriginDeleteCapability(account)
      return {
        ...info,
        originDeleteFromProviderCapable: cap.canTrashOnProvider,
        originDeleteBlockReason: cap.blockReason,
        originDeleteTrashMethod: cap.trashMethod,
      }
    } catch {
      return info
    }
  }

  private toAccountInfo(account: EmailAccountConfig): EmailAccountInfo {
    const defaultFolders = getFoldersForAccountOperation(account, undefined)
    return {
      id: account.id,
      displayName: account.displayName,
      email: account.email,
      provider: account.provider,
      status: account.status,
      processingPaused: account.processingPaused === true,
      deleteFromProviderOnLocalDelete: account.deleteFromProviderOnLocalDelete === true,
      lastError: account.lastError,
      lastSyncAt: account.lastSyncAt,
      folders: {
        monitored: defaultFolders.monitored,
        inbox: defaultFolders.inbox,
      },
      capabilities: getProviderAccountCapabilities(account),
      mailboxes: resolveMailboxesForAccount(account).map((s) => ({
        mailboxId: s.mailboxId,
        label: s.label,
        isDefault: s.isDefault,
        providerMailboxResourceRef: s.providerMailboxResourceRef,
      })),
      sync: {
        /** 0 = full history window for orchestrator (matches syncOrchestrator default). */
        maxAgeDays: account.sync?.maxAgeDays ?? 0,
        batchSize: account.sync?.batchSize ?? 50,
        syncWindowDays: typeof account.sync?.syncWindowDays === 'number' ? account.sync.syncWindowDays : 30,
        maxMessagesPerPull: typeof account.sync?.maxMessagesPerPull === 'number' ? account.sync.maxMessagesPerPull : 500,
      },
      ...(account.provider === 'imap' && account.imap
        ? {
            imapHost: account.imap.host,
            imapPort: account.imap.port,
            imapSecurity: account.imap.security,
          }
        : {}),
    }
  }
  
  private sanitizeMessage(raw: RawEmailMessage, accountId: string): SanitizedMessage {
    // D5.2 invariant-0 guard: only derive snippet text from untrusted HTML when
    // the cutover is OFF; flag-on the guest owns body derivation (fail closed).
    if (!raw.bodyText && raw.bodyHtml) assertNoInlineParse('gateway.sanitizeMessage.htmlToText')
    const bodyText = raw.bodyText || sanitizeHtmlToText(raw.bodyHtml || '')
    
    return {
      id: raw.id,
      threadId: raw.threadId,
      accountId,
      subject: sanitizeSubject(raw.subject),
      from: {
        email: sanitizeEmailAddress(raw.from.email),
        name: raw.from.name ? sanitizeDisplayName(raw.from.name) : undefined
      },
      to: raw.to.map(addr => ({
        email: sanitizeEmailAddress(addr.email),
        name: addr.name ? sanitizeDisplayName(addr.name) : undefined
      })),
      cc: raw.cc?.map(addr => ({
        email: sanitizeEmailAddress(addr.email),
        name: addr.name ? sanitizeDisplayName(addr.name) : undefined
      })),
      date: this.formatDate(raw.date),
      timestamp: raw.date.getTime(),
      snippet: generateSnippet(bodyText),
      flags: {
        seen: raw.flags.seen,
        flagged: raw.flags.flagged,
        answered: raw.flags.answered,
        draft: raw.flags.draft,
        deleted: raw.flags.deleted,
        labels: raw.labels
      },
      hasAttachments: Boolean(
        raw.hasAttachments ?? ((raw.attachmentCount ?? 0) > 0),
      ),
      attachmentCount: Math.max(0, raw.attachmentCount ?? 0),
      folder: raw.folder
    }
  }
  
  private sanitizeMessageDetail(raw: RawEmailMessage, accountId: string): SanitizedMessageDetail {
    const base = this.sanitizeMessage(raw, accountId)
    
    // Extract and sanitize body
    let bodyText: string
    if (raw.bodyText) {
      bodyText = raw.bodyText
    } else if (raw.bodyHtml) {
      // D5.2 invariant-0 guard: deriving display text from untrusted HTML in the
      // orchestrator is forbidden while the cutover is ON (the guest derives it).
      // Reaching here flag-on is a missed-cutover regression → fail closed.
      assertNoInlineParse('gateway.sanitizeMessageDetail.htmlToText')
      bodyText = sanitizeHtmlToText(raw.bodyHtml)
    } else {
      bodyText = ''
    }
    
    return {
      ...base,
      bodyText,
      replyTo: raw.replyTo ? {
        email: sanitizeEmailAddress(raw.replyTo.email),
        name: raw.replyTo.name ? sanitizeDisplayName(raw.replyTo.name) : undefined
      } : undefined,
      headers: {
        messageId: raw.headers?.messageId,
        inReplyTo: raw.headers?.inReplyTo,
        references: raw.headers?.references
      },
      // B2 byte-courier: pass opaque raw bytes through untouched (flag-gated upstream).
      rawRfc822: raw.rawRfc822,
      // B2.1 (D4): pass opaque provider-structured-json through untouched.
      providerStructuredJson: raw.providerStructuredJson,
    }
  }
  
  private formatDate(date: Date): string {
    return date.toISOString()
  }
}

// Singleton instance
export const emailGateway = new EmailGateway()


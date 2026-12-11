/**
 * Vault Service - Core business logic for password manager
 * Handles unlock, lock, CRUD operations, session management, and autolock
 */

import { randomBytes, timingSafeEqual } from 'crypto'
import type { Container, VaultItem, VaultSession, VaultStatus, VaultSettings, Field, ItemCategory } from './types'
import {
  canAccessCategory,
  canAttachContext,
  LEGACY_CATEGORY_TO_RECORD_TYPE,
  type VaultTier,
  type HandshakeBindingPolicy,
  type HandshakeTarget,
  type AttachEvalResult,
} from './types'
import {
  generateRandomKey,
  zeroize,
  deriveFieldKey,
  decryptField,
  buildAAD,
  deriveKEK,
  type KDFParams,
} from './crypto'
import type { UnlockProvider, ProviderState, UnlockProviderType } from './unlockProvider'
import { resolveProvider } from './unlockProvider'
import {
  sealRecord,
  openRecord,
  ENVELOPE_SCHEMA_VERSION,
  LEGACY_SCHEMA_VERSION,
} from './envelope'
import { DecryptCache } from './cache'
import {
  matchOrigin as matchOriginFn,
  parseOrigin as parseOriginFn,
  registrableDomain as registrableDomainFn,
} from '../../../../../packages/shared/src/vault/originPolicy'
import {
  importDocument,
  getDocument,
  listDocuments,
  deleteDocument,
  updateDocumentMeta,
} from './documentService'
import type { VaultDocument, DocumentImportResult } from './types'
import {
  createVaultDB,
  openVaultDB,
  closeVaultDB,
  vaultExists,
  getVaultPath,
  getVaultMetaPath,
  listVaultsForAccount,
  readVaultOwnerFromMetaFile,
  registerVault,
  unregisterVault,
  VaultPlainFileError,
  isPlainVaultFile,
  getLastActiveVault,
  setLastActiveVault,
} from './db'
import {
  VAULT_KEY_FORMAT,
  VAULT_KEY_ERROR,
  NO_PROTECTED_STORAGE_MESSAGE,
  NO_USABLE_DEVICE_KEY_MESSAGE,
  CANNOT_OPEN_HERE_MESSAGE,
  accountTag,
  deviceProtectionAvailable,
  generateRecoveryKey,
  hasUsableDeviceCopy,
  makePasswordCopy,
  makeRecoveryCopy,
  openPasswordCopy,
  openRecoveryCopy,
  readDeviceCopy,
  removeDeviceCopies,
  unwrapDataKey,
  vaultKeyError,
  wrapDataKey,
  writeDeviceCopy,
  type PasswordCopy,
  type RecoveryCopy,
  type VaultKind,
} from './vaultKeys'
import { getCachedUserInfo } from '../../../src/auth/session'
import {
  getCurrentAccountIdentity,
  hasVaultOwnerMetadata,
  vaultOwnerMatchesSession,
  VAULT_ACCOUNT_ERROR,
  type VaultOwnerRecord,
} from './vaultOwnerIdentity'
import { readFileSync, unlinkSync, existsSync as fsExistsSync, mkdirSync } from 'fs'
import { dirname } from 'path'

import { atomicWriteFileSync } from './atomicWrite'
import {
  listProfiles,
  getProfile,
  createProfile,
  updateProfile,
  archiveProfile,
  deleteProfile,
  duplicateProfile,
  uploadProfileDocument,
  updateProfileDocumentMeta,
  deleteProfileDocument,
  resolveProfilesForHandshake,
  getProfileDocumentContent,
  retryDocumentWithVision,
  getDocumentPageCount,
  getDocumentPage,
  getDocumentPageList,
  getDocumentFullText,
  searchDocumentPages,
  type DocumentPageInfo,
  type DocumentSearchMatch,
} from './hsContextProfileService'
import type { CreateProfileInput, UpdateProfileInput } from './hsContextProfileService'
import { getLedgerDb } from '../handshake/ledger'
import { syncHandshakesForProfile } from '../handshake/handshakeConfidentiality'
import {
  saveAnthropicApiKey as _saveAnthropicApiKey,
  getAnthropicApiKeyAsync as _getAnthropicApiKeyAsync,
  hasAnthropicApiKey as _hasAnthropicApiKey,
  removeAnthropicApiKey as _removeAnthropicApiKey,
  validateAnthropicApiKey as _validateAnthropicApiKey,
} from './vaultApiKeyService'
import {
  requestOriginalDocumentContent as _requestOriginalDocumentContent,
  requestLinkOpenApproval as _requestLinkOpenApproval,
} from './hsContextAccessService'

/** Why the vault status changed (sent to every window and extension). */
export interface VaultStatusEvent {
  reason: 'created' | 'unlocked' | 'locked' | 'recovery-key' | 'kind-changed'
  vaultId: string
  isUnlocked: boolean
}

const OWNER_FIELDS = [
  'owner_wrdesk_user_id',
  'owner_sub',
  'owner_iss',
  'owner_email',
  'owner_email_verified',
  'owner_claimed_at',
  'vault_schema_version',
] as const

/** Vaults without a kind (key format 1, before standard vaults existed) are extra protected. */
function vaultKindOf(meta: Record<string, any>): VaultKind {
  return meta?.vault_kind === 'standard' ? 'standard' : 'extra_protected'
}

export class VaultService {
  private db: any | null = null
  private session: VaultSession | null = null
  private currentVaultId: string = 'default' // Currently active vault
  /** Kind of the open vault ('extra_protected' while locked). */
  private currentVaultKind: VaultKind = 'extra_protected'
  /** Set after successful unlock; cleared on lock. */
  private currentVaultOwner: VaultOwnerRecord | null = null
  /** Fingerprint of SSO session at unlock time: sub|iss|wrdesk */
  private sessionFingerprintAtUnlock: string | null = null
  private autoLockTimer: NodeJS.Timeout | null = null
  private settings: VaultSettings = {
    autoLockMinutes: 30, // Default: 30 minutes
    autofillEnabled: true, // Global toggle: default ON
    autofillSections: {    // Per-section: all default ON
      login: true,
      identity: true,
      company: true,
      custom: true,
    },
  }
  
  // Rate limiting
  private unlockAttempts: number[] = [] // Timestamps
  
  // Connection state tracking
  private dbValid: boolean = false // Track if database connection is valid

  // Per-record decrypt cache (TTL=60s, max 16 entries, flushed on lock)
  private decryptCache = new DecryptCache({ ttlMs: 60_000, maxEntries: 16 })

  // Unlock provider abstraction
  private provider: UnlockProvider | null = null
  private providerStates: ProviderState[] = []
  private activeProviderType: UnlockProviderType = 'passphrase'

  constructor() {
    console.log('[VAULT] VaultService initialized')
    console.log('[VAULT] Vault path:', getVaultPath())
  }

  // ==========================================================================
  // Vault Creation & Unlock
  // ==========================================================================

  /**
   * Create a new vault.
   *
   * kind "standard": a random vault key kept only in a device copy (OS protected storage, per
   * account). Opens when the user signs in on this device. Refused when the OS offers no real
   * protected storage (fail closed).
   * kind "extra_protected": the vault key is wrapped by a key derived from `masterPassword`.
   *
   * When `kind` is omitted: extra protected if a password is given, otherwise standard.
   */
  async createVault(
    masterPassword: string | null | undefined,
    vaultName: string,
    vaultId?: string,
    providerType: UnlockProviderType = 'passphrase',
    kind?: VaultKind,
  ): Promise<string> {
    const accountOwner = getCurrentAccountIdentity(getCachedUserInfo())
    if (!accountOwner) {
      throw new Error('Authentication required — log in to create a vault')
    }
    const vaultKind: VaultKind = kind ?? (masterPassword ? 'extra_protected' : 'standard')

    if (vaultKind === 'standard' && !deviceProtectionAvailable()) {
      throw vaultKeyError(VAULT_KEY_ERROR.NO_PROTECTED_STORAGE, NO_PROTECTED_STORAGE_MESSAGE)
    }
    if (vaultKind === 'extra_protected' && (typeof masterPassword !== 'string' || masterPassword.length === 0)) {
      throw vaultKeyError(VAULT_KEY_ERROR.NEEDS_PASSWORD, 'A password is required for an extra protected vault.')
    }

    // Generate unique vault ID if not provided
    if (!vaultId) {
      vaultId = `vault_${Date.now()}_${randomBytes(4).toString('hex')}`
    }

    // Check if vault already exists
    if (vaultExists(vaultId)) {
      throw new Error(`Vault with ID "${vaultId}" already exists`)
    }

    console.log('[VAULT] Creating new vault:', vaultId, vaultName, 'kind:', vaultKind)

    // One vault is open at a time: close the current one first.
    if (this.session) this.lock()

    const dek = generateRandomKey()
    const vaultKey = generateRandomKey()
    const meta: Record<string, any> = {
      key_format: VAULT_KEY_FORMAT,
      vault_kind: vaultKind,
      wrappedDEK: await wrapDataKey(dek, vaultKey, vaultId),
    }
    if (vaultKind === 'extra_protected') {
      meta.password = await makePasswordCopy(vaultKey, masterPassword as string, vaultId)
      meta.unlockProviders = [{ type: providerType, name: 'Master Password', enrolled_at: Date.now(), data: {} }]
      meta.activeProviderType = providerType
    } else {
      writeDeviceCopy(vaultId, accountOwner, vaultKey)
    }

    try {
      this.db = await createVaultDB(dek, vaultId)
    } catch (e) {
      if (vaultKind === 'standard') removeDeviceCopies(vaultId)
      zeroize(dek)
      zeroize(vaultKey)
      throw e
    }
    this.dbValid = true
    this.writeVaultMeta(vaultId, meta, accountOwner)
    registerVault(vaultId, vaultName, accountOwner)

    this.settings = { ...VaultService.DEFAULT_SETTINGS, autofillSections: { ...VaultService.DEFAULT_SETTINGS.autofillSections } }
    this.saveSettings()

    this.provider = null
    this.providerStates = meta.unlockProviders ?? []
    this.activeProviderType = providerType
    this.activateSession(dek, vaultKey, vaultId, vaultKind, accountOwner, vaultKind === 'standard' ? 'device' : providerType)
    console.log('[VAULT] ✅ Vault created successfully:', vaultId, 'kind:', vaultKind)
    this.emitStatus('created')
    return vaultId
  }

  /**
   * Unlock an extra protected vault with its password. A standard vault is opened with
   * openStandard() (no password). Selecting another vault while one is open switches to it once
   * the new vault's key is verified.
   *
   * @param masterPassword  Passphrase credential (for the passphrase provider)
   * @param vaultId         Which vault to unlock
   * @param providerType    Which provider to use (defaults to the vault's active provider)
   */
  async unlock(
    masterPassword: string,
    vaultId: string = 'default',
    providerType?: UnlockProviderType,
  ): Promise<string> {
    const owner = this.assertVaultUsableByAccount(vaultId, 'unlock')

    if (this.session && this.currentVaultId === vaultId) {
      throw new Error('Vault is already unlocked')
    }

    // Rate limiting: max 5 attempts per minute
    this.cleanupUnlockAttempts()
    if (this.unlockAttempts.length >= 5) {
      throw new Error('Too many unlock attempts. Please wait a minute.')
    }
    this.unlockAttempts.push(Date.now())

    console.log('[VAULT] Unlocking vault...')

    const meta = this.readVaultMetaFile(vaultId)
    if (vaultKindOf(meta) === 'standard') {
      throw vaultKeyError(VAULT_KEY_ERROR.STANDARD_NEEDS_NO_PASSWORD, 'This vault opens when you sign in and has no password.')
    }

    let dek: Buffer
    let vaultKey: Buffer
    let provider: UnlockProvider | null = null
    const effectiveProviderType = providerType || (meta.activeProviderType as UnlockProviderType) || 'passphrase'
    if (meta.key_format === VAULT_KEY_FORMAT) {
      if (!meta.password) throw vaultKeyError(VAULT_KEY_ERROR.NEEDS_PASSWORD, 'This vault has no password.')
      vaultKey = await openPasswordCopy(meta.password as PasswordCopy, masterPassword, vaultId)
      try {
        dek = await unwrapDataKey(meta.wrappedDEK, vaultKey, vaultId)
      } catch (e) {
        zeroize(vaultKey)
        throw e
      }
    } else {
      // Key format 1: the password-derived key is the vault key.
      const rawMeta = this.loadVaultMetaRaw(vaultId)
      provider = resolveProvider(effectiveProviderType)
      const providerState = rawMeta.providerStates?.find((ps) => ps.type === effectiveProviderType)
      const r = await provider.unlock(masterPassword, {
        salt: rawMeta.salt,
        wrappedDEK: rawMeta.wrappedDEK,
        kdfParams: rawMeta.kdfParams,
        providerState,
      })
      dek = r.dek
      vaultKey = r.kek
    }

    await this.openWithKeys(dek, vaultKey, vaultId, 'extra_protected', owner, effectiveProviderType, provider)
    this.providerStates = (meta.unlockProviders as ProviderState[]) || []
    this.activeProviderType = effectiveProviderType
    console.log('[VAULT] ✅ Vault unlocked successfully via', effectiveProviderType)
    this.emitStatus('unlocked')
    // Convert token to hex only at the transport boundary
    return this.session!.extensionToken.toString('hex')
  }

  /**
   * Open a standard vault with this account's device copy of its vault key (no password).
   * Without `vaultId` the account's last active vault is used.
   */
  async openStandard(vaultId?: string): Promise<string> {
    const account = getCurrentAccountIdentity(getCachedUserInfo())
    if (!account) throw vaultKeyError(VAULT_KEY_ERROR.NOT_SIGNED_IN, 'Sign in to open this vault.')
    const targetId = vaultId || getLastActiveVault(accountTag(account))
    if (!targetId) throw new Error('No vault selected')
    const owner = this.assertVaultUsableByAccount(targetId, 'unlock')

    const meta = this.readVaultMetaFile(targetId)
    if (vaultKindOf(meta) !== 'standard') {
      throw vaultKeyError(VAULT_KEY_ERROR.NEEDS_PASSWORD, 'This vault is extra protected and needs its password.')
    }
    if (this.session && this.currentVaultId === targetId) {
      return this.session.extensionToken.toString('hex')
    }

    // A device copy that is missing, cannot be unwrapped by this OS account, or does not open the
    // data key all mean the same to the user: no usable key here, so the recovery key or nothing.
    const noUsableKey = () =>
      meta.recovery
        ? vaultKeyError(VAULT_KEY_ERROR.DEVICE_COPY_MISSING, NO_USABLE_DEVICE_KEY_MESSAGE)
        : vaultKeyError(VAULT_KEY_ERROR.CANNOT_OPEN_HERE, CANNOT_OPEN_HERE_MESSAGE)
    const vaultKey = readDeviceCopy(targetId, owner)
    if (!vaultKey) throw noUsableKey()
    let dek: Buffer
    try {
      dek = await unwrapDataKey(meta.wrappedDEK, vaultKey, targetId)
    } catch {
      zeroize(vaultKey)
      throw noUsableKey()
    }
    await this.openWithKeys(dek, vaultKey, targetId, 'standard', owner, 'device', null)
    this.providerStates = []
    console.log('[VAULT] ✅ Standard vault opened with the device key')
    this.emitStatus('unlocked')
    return this.session!.extensionToken.toString('hex')
  }

  /**
   * Called when a session becomes valid: opens the account's standard vault without a password.
   * Opens the last active vault if it is standard, otherwise nothing when the last active vault is
   * extra protected, otherwise the newest standard vault with a device copy. Never throws.
   */
  async openStandardAtSignIn(reason: string): Promise<string | null> {
    try {
      const info = getCachedUserInfo()
      const account = getCurrentAccountIdentity(info)
      if (!account) return null
      if (this.session) {
        if (this.isActiveVaultAccountAlignedWithSession()) return this.currentVaultId
        this.lock()
      }
      const owned = listVaultsForAccount(info ?? null).vaults
      const last = getLastActiveVault(accountTag(account))
      const lastRow = last ? owned.find((v) => v.id === last) : undefined
      let target: string | null = null
      if (lastRow) {
        if (this.getVaultKind(lastRow.id) !== 'standard') return null
        target = lastRow.id
      } else {
        const standard = owned
          .filter((v) => this.getVaultKind(v.id) === 'standard' && hasUsableDeviceCopy(v.id, account) && !isPlainVaultFile(v.id))
          .sort((a, b) => (b.created || 0) - (a.created || 0))
        target = standard[0]?.id ?? null
      }
      if (!target || !hasUsableDeviceCopy(target, account)) return null
      await this.openStandard(target)
      console.log('[VAULT] Standard vault opened at sign-in:', target, `(${reason})`)
      return target
    } catch (e: any) {
      console.warn('[VAULT] Standard vault not opened at sign-in:', e?.code ?? '', e?.message ?? e)
      return null
    }
  }

  /**
   * Open a standard vault with its recovery key (e.g. on another device or after an OS profile
   * reset). Writes a new device copy for this account when protected storage is available.
   */
  async unlockWithRecoveryKey(recoveryKey: string, vaultId: string): Promise<string> {
    const owner = this.assertVaultUsableByAccount(vaultId, 'unlock')
    this.cleanupUnlockAttempts()
    if (this.unlockAttempts.length >= 5) {
      throw new Error('Too many unlock attempts. Please wait a minute.')
    }
    this.unlockAttempts.push(Date.now())

    const meta = this.readVaultMetaFile(vaultId)
    if (!meta.recovery) {
      throw vaultKeyError(VAULT_KEY_ERROR.NO_RECOVERY_COPY, 'This vault has no recovery key.')
    }
    const vaultKey = await openRecoveryCopy(meta.recovery as RecoveryCopy, recoveryKey, vaultId)
    let dek: Buffer
    try {
      dek = await unwrapDataKey(meta.wrappedDEK, vaultKey, vaultId)
    } catch (e) {
      zeroize(vaultKey)
      throw e
    }
    const kind = vaultKindOf(meta)
    if (kind === 'standard' && deviceProtectionAvailable()) {
      writeDeviceCopy(vaultId, owner, vaultKey)
      console.log('[VAULT] Device key restored from the recovery key')
    }
    await this.openWithKeys(dek, vaultKey, vaultId, kind, owner, 'recovery', null)
    this.emitStatus('unlocked')
    return this.session!.extensionToken.toString('hex')
  }

  /**
   * Create (or replace) the recovery key of the open standard vault. Returns the key for display,
   * once. It is never stored or logged; only a copy of the vault key wrapped by it is stored.
   */
  async createRecoveryKey(): Promise<string> {
    this.ensureUnlocked()
    if (this.currentVaultKind !== 'standard') {
      throw new Error('A recovery key is available for standard vaults only.')
    }
    const { raw, display } = generateRecoveryKey()
    try {
      const meta = this.readVaultMetaFile(this.currentVaultId)
      meta.recovery = await makeRecoveryCopy(this.session!.kek, raw, this.currentVaultId)
      this.writeVaultMeta(this.currentVaultId, meta)
    } finally {
      zeroize(raw)
    }
    console.log('[VAULT] Recovery key created for vault', this.currentVaultId)
    this.emitStatus('recovery-key')
    return display
  }

  /**
   * Switch the kind of the open vault without re-encrypting any record (only the wrapping of the
   * vault key changes).
   *   to "standard":        `currentPassword` is checked once, a device copy is added and the
   *                          password copy removed.
   *   to "extra_protected":  a password copy under `newPassword` is added; the device copies and
   *                          the recovery copy are removed.
   */
  async changeVaultKind(target: VaultKind, opts: { currentPassword?: string; newPassword?: string }): Promise<VaultKind> {
    this.ensureUnlocked()
    const vaultId = this.currentVaultId
    const owner = this.currentVaultOwner!
    const meta = this.readVaultMetaFile(vaultId)
    const kind = vaultKindOf(meta)
    if (kind === target) return kind
    const vaultKey = this.session!.kek
    const dek = this.session!.vmk

    if (target === 'standard') {
      if (!deviceProtectionAvailable()) {
        throw vaultKeyError(VAULT_KEY_ERROR.NO_PROTECTED_STORAGE, NO_PROTECTED_STORAGE_MESSAGE)
      }
      await this.verifyPassword(meta, opts.currentPassword ?? '', vaultId, vaultKey)
      writeDeviceCopy(vaultId, owner, vaultKey)
      const next: Record<string, any> = {
        key_format: VAULT_KEY_FORMAT,
        vault_kind: 'standard',
        wrappedDEK: await wrapDataKey(dek, vaultKey, vaultId),
      }
      this.writeVaultMeta(vaultId, next, undefined, true)
      this.removeLegacyKeyRows()
      this.providerStates = []
      this.currentVaultKind = 'standard'
      if (this.autoLockTimer) {
        clearTimeout(this.autoLockTimer)
        this.autoLockTimer = null
      }
    } else {
      if (typeof opts.newPassword !== 'string' || opts.newPassword.length === 0) {
        throw vaultKeyError(VAULT_KEY_ERROR.NEEDS_PASSWORD, 'A password is required for an extra protected vault.')
      }
      const providerStates = [{ type: 'passphrase' as UnlockProviderType, name: 'Master Password', enrolled_at: Date.now(), data: {} }]
      const next: Record<string, any> = {
        key_format: VAULT_KEY_FORMAT,
        vault_kind: 'extra_protected',
        wrappedDEK: await wrapDataKey(dek, vaultKey, vaultId),
        password: await makePasswordCopy(vaultKey, opts.newPassword, vaultId),
        unlockProviders: providerStates,
        activeProviderType: 'passphrase',
      }
      this.writeVaultMeta(vaultId, next, undefined, true)
      removeDeviceCopies(vaultId)
      this.providerStates = providerStates
      this.activeProviderType = 'passphrase'
      this.currentVaultKind = 'extra_protected'
      this.startAutoLockTimer()
    }
    console.log('[VAULT] Vault kind changed:', vaultId, kind, '->', target)
    this.emitStatus('kind-changed')
    return target
  }

  /** Throws WRONG_PASSWORD unless `password` opens the password copy (or format-1 wrapping) of the open vault. */
  private async verifyPassword(meta: Record<string, any>, password: string, vaultId: string, vaultKey: Buffer): Promise<void> {
    if (!password) throw vaultKeyError(VAULT_KEY_ERROR.NEEDS_PASSWORD, 'Enter the current password of this vault.')
    let candidate: Buffer
    if (meta.key_format === VAULT_KEY_FORMAT) {
      candidate = await openPasswordCopy(meta.password as PasswordCopy, password, vaultId)
    } else {
      const raw = this.loadVaultMetaRaw(vaultId)
      candidate = await deriveKEK(password, raw.salt, raw.kdfParams)
    }
    const ok = candidate.length === vaultKey.length && timingSafeEqual(candidate, vaultKey)
    zeroize(candidate)
    if (!ok) throw vaultKeyError(VAULT_KEY_ERROR.WRONG_PASSWORD, 'Incorrect password')
  }

  /** Key-format-1 copies of salt / wrapped DEK / KDF params inside the DB are obsolete after a kind change. */
  private removeLegacyKeyRows(): void {
    try {
      this.db?.prepare("DELETE FROM vault_meta WHERE key IN ('salt', 'wrapped_dek', 'kdf_params')").run()
    } catch {
      /* table missing: nothing to remove */
    }
  }

  /**
   * Account checks shared by every way of opening a vault: the vault exists, is not a plain file
   * from an earlier test build, has an owner, and the owner is the signed-in account.
   * This is an owner check in code (see vaultKeys.ts), not cryptographic account binding.
   */
  private assertVaultUsableByAccount(vaultId: string, operation: string): VaultOwnerRecord {
    if (!vaultExists(vaultId)) {
      throw new Error(`Vault does not exist: ${vaultId}`)
    }
    if (isPlainVaultFile(vaultId)) {
      throw new VaultPlainFileError(vaultId)
    }
    const ownerMeta = readVaultOwnerFromMetaFile(vaultId)
    if (!hasVaultOwnerMetadata(ownerMeta)) {
      const e = new Error(
        'This vault has no account owner on file. It cannot be used until you run the legacy claim/migration flow.',
      )
      ;(e as any).code = VAULT_ACCOUNT_ERROR.LEGACY_REQUIRES_CLAIM
      throw e
    }
    const session = getCachedUserInfo()
    if (!vaultOwnerMatchesSession(ownerMeta, session)) {
      console.log(
        '[VAULT_ACCOUNT_MISMATCH]',
        JSON.stringify({
          vaultId,
          operation,
          vaultOwner_wrdesk_user_id: String(ownerMeta!.owner_wrdesk_user_id || '').slice(0, 64),
          current_wrdesk_user_id: String(session?.wrdesk_user_id || session?.sub || '').slice(0, 64),
        }),
      )
      const e = new Error(VAULT_ACCOUNT_ERROR.MISMATCH_UNLOCK)
      ;(e as any).code = VAULT_ACCOUNT_ERROR.MISMATCH_UNLOCK
      throw e
    }
    return ownerMeta as VaultOwnerRecord
  }

  /**
   * Open the vault DB with verified keys and make it the active vault. On failure both keys are
   * zeroized and the previous state is kept. A vault that is open is closed only after the new one
   * opened.
   */
  private async openWithKeys(
    dek: Buffer,
    vaultKey: Buffer,
    vaultId: string,
    kind: VaultKind,
    owner: VaultOwnerRecord,
    providerType: string,
    provider: UnlockProvider | null,
  ): Promise<void> {
    let db: any
    try {
      db = await openVaultDB(dek, vaultId)
    } catch (error) {
      zeroize(dek)
      zeroize(vaultKey)
      provider?.lock()
      if (error instanceof VaultPlainFileError) throw error
      throw new Error('Failed to open vault database')
    }
    if (this.session) this.lock()
    this.db = db
    this.dbValid = true
    this.provider = provider
    this.loadSettings()
    this.activateSession(dek, vaultKey, vaultId, kind, owner, providerType)
  }

  /** Session state after a vault opened (create or unlock). */
  private activateSession(
    dek: Buffer,
    vaultKey: Buffer,
    vaultId: string,
    kind: VaultKind,
    owner: VaultOwnerRecord,
    providerType: string,
  ): void {
    // Set only after the vault is really open (a refused unlock leaves the current vault as it was).
    this.currentVaultId = vaultId
    this.currentVaultKind = kind
    this.session = {
      vmk: dek,
      kek: vaultKey,
      extensionToken: this.generateToken(),
      lastActivity: Date.now(),
      providerType,
    }
    this.startAutoLockTimer()
    this.currentVaultOwner = owner
    this.sessionFingerprintAtUnlock = this.fingerprintSessionFromInfo(getCachedUserInfo())
    try {
      setLastActiveVault(accountTag(owner), vaultId)
    } catch (e: any) {
      console.warn('[VAULT] Could not remember the last active vault:', e?.message ?? e)
    }
  }

  // ==========================================================================
  // Status events (every create, unlock and lock path goes through here)
  // ==========================================================================

  private statusListeners = new Set<(event: VaultStatusEvent) => void>()

  /** Subscribe to vault status changes. Returns the unsubscribe function. */
  onStatusChanged(listener: (event: VaultStatusEvent) => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  private emitStatus(reason: VaultStatusEvent['reason']): void {
    const event: VaultStatusEvent = { reason, vaultId: this.currentVaultId, isUnlocked: !!this.session }
    for (const l of this.statusListeners) {
      try {
        l(event)
      } catch (e: any) {
        console.warn('[VAULT] status listener failed:', e?.message ?? e)
      }
    }
  }

  /** Kind of a vault from its meta file; vaults without a kind are extra protected (password). */
  getVaultKind(vaultId: string): VaultKind {
    try {
      return vaultKindOf(this.readVaultMetaFile(vaultId))
    } catch {
      return 'extra_protected'
    }
  }

  /** True when the vault's meta file holds a recovery copy. Never throws. */
  private vaultHasRecoveryCopy(vaultId: string): boolean {
    try {
      return !!this.readVaultMetaFile(vaultId).recovery
    } catch {
      return false
    }
  }

  private readVaultMetaFile(vaultId: string): Record<string, any> {
    const metaPath = getVaultMetaPath(vaultId)
    if (!fsExistsSync(metaPath)) {
      throw new Error('Vault metadata file is missing. Location: ' + metaPath)
    }
    return JSON.parse(readFileSync(metaPath, 'utf-8'))
  }

  /**
   * Write the meta file. Owner fields come from `owner` or are carried over from the existing file.
   * With `replaceKeys` the key fields of the previous file are dropped (kind change), otherwise
   * other existing fields are kept.
   */
  private writeVaultMeta(vaultId: string, keyMeta: Record<string, any>, owner?: VaultOwnerRecord, replaceKeys = false): void {
    const metaPath = getVaultMetaPath(vaultId)
    let prev: Record<string, any> = {}
    if (fsExistsSync(metaPath)) {
      try {
        prev = JSON.parse(readFileSync(metaPath, 'utf-8'))
      } catch {
        prev = {}
      }
    }
    const out: Record<string, any> = {}
    for (const k of OWNER_FIELDS) {
      if (owner && (owner as any)[k] !== undefined) out[k] = (owner as any)[k]
      else if (prev[k] !== undefined) out[k] = prev[k]
    }
    if (!replaceKeys) {
      for (const [k, v] of Object.entries(prev)) {
        if (!(k in out)) out[k] = v
      }
    }
    Object.assign(out, keyMeta)
    try {
      mkdirSync(dirname(metaPath), { recursive: true })
    } catch {
      /* exists */
    }
    atomicWriteFileSync(metaPath, JSON.stringify(out, null, 2))
  }

  /**
   * Delete vault (remove database and metadata files)
   * Can only delete when vault is unlocked (for security)
   */
  async deleteVault(vaultId?: string): Promise<void> {
    // Use current vault if not specified
    const targetVaultId = vaultId || this.currentVaultId

    // Must be unlocked to delete (security measure)
    if (!this.session || this.currentVaultId !== targetVaultId) {
      throw new Error('Vault must be unlocked to delete it')
    }

    console.log('[VAULT] Deleting vault:', targetVaultId)

    const vaultPath = getVaultPath(targetVaultId)
    const metaPath = getVaultMetaPath(targetVaultId)

    // Lock vault first
    this.lock()

    try {
      // Delete database file
      if (fsExistsSync(vaultPath)) {
        unlinkSync(vaultPath)
        console.log('[VAULT] Deleted vault database:', vaultPath)
      }

      // Delete metadata file
      if (fsExistsSync(metaPath)) {
        unlinkSync(metaPath)
        console.log('[VAULT] Deleted vault metadata:', metaPath)
      }

      // Device copies of the vault key (all accounts)
      removeDeviceCopies(targetVaultId)

      // Unregister from registry
      unregisterVault(targetVaultId)

      console.log('[VAULT] ✅ Vault deleted successfully:', targetVaultId)
    } catch (error: any) {
      console.error('[VAULT] Error deleting vault:', error)
      throw new Error(`Failed to delete vault: ${error.message}`)
    }
  }

  /**
   * List vaults visible to the current SSO account (foreign / legacy returned separately in status when needed).
   */
  getAvailableVaults(): Array<{ id: string; name: string; created: number }> {
    return listVaultsForAccount(getCachedUserInfo() ?? null).vaults
  }

  getVaultListAccountDetail() {
    return listVaultsForAccount(getCachedUserInfo() ?? null)
  }

  /** True if unlocked vault was opened under the current session identity. */
  isActiveVaultAccountAlignedWithSession(): boolean {
    if (!this.session || !this.db) return true
    const s = getCachedUserInfo()
    if (!s?.sub) return false
    if (!this.currentVaultOwner) return false
    if (!vaultOwnerMatchesSession(this.currentVaultOwner, s)) return false
    return this.sessionFingerprintAtUnlock === this.fingerprintSessionFromInfo(s)
  }

  private fingerprintSessionFromInfo(s: ReturnType<typeof getCachedUserInfo>): string | null {
    if (!s?.sub?.trim() || !s.iss?.trim()) return null
    return `${s.sub.trim()}|${s.iss.trim()}|${(s.wrdesk_user_id || s.sub).trim()}`
  }

  /**
   * Lock vault (clear session and close database)
   */
  lock(): void {
    if (!this.session) {
      console.log('[VAULT] Vault already locked')
      return
    }

    console.log('[VAULT] Locking vault...')

    // Flush decrypt cache FIRST (before losing keys)
    this.decryptCache.flush()

    // Close database
    if (this.db) {
      closeVaultDB(this.db)
      this.db = null
    }

    // Zeroize all key material: DEK, KEK, and session token
    if (this.session.vmk) {
      zeroize(this.session.vmk)
    }
    if (this.session.kek) {
      zeroize(this.session.kek)
    }
    if (this.session.extensionToken) {
      zeroize(this.session.extensionToken)
    }

    // Tell the provider to clear its own in-memory material
    if (this.provider) {
      this.provider.lock()
      this.provider = null
    }

    // Clear session
    this.session = null
    this.dbValid = false
    this.currentVaultOwner = null
    this.sessionFingerprintAtUnlock = null
    this.currentVaultId = 'default'

    this.currentVaultKind = 'extra_protected'

    // Stop autolock timer
    if (this.autoLockTimer) {
      clearTimeout(this.autoLockTimer)
      this.autoLockTimer = null
    }

    console.log('[VAULT] ✅ Vault locked')
    this.emitStatus('locked')
  }

  // ==========================================================================
  // Application Key Derivation — Phase B
  // ==========================================================================

  /**
   * Derive a purpose-specific application key from the vault master key.
   *
   * Uses HKDF-SHA256 (the same primitive already used internally for
   * field-encryption keys via `deriveFieldKey`).  The `info` parameter is
   * the application-purpose discriminator and MUST be versioned per its
   * caller's needs (e.g. 'validator-seal-key-v1') so that future algorithm
   * or schema changes produce a different key.
   *
   * Returns null if the vault is not unlocked.  Caller is responsible for
   * zeroizing the returned Buffer when no longer needed.
   *
   * @param info  Application-purpose discriminator.  MUST include a version
   *              suffix.  The HKDF context is 'beap-application-key-
   *              derivation-v1' (fixed) and `info` is the per-purpose label.
   */
  deriveApplicationKey(info: string): Buffer | null {
    if (!this.session?.vmk) return null
    return deriveFieldKey(
      this.session.vmk,
      'beap-application-key-derivation-v1',
      info,
    )
  }

  /**
   * Get vault status
   */
  getStatus(vaultId?: string): VaultStatus {
    const targetVaultId = vaultId || this.currentVaultId
    const exists = vaultExists(targetVaultId)
    const isCurrentVault = targetVaultId === this.currentVaultId

    // Determine available providers for this vault
    let unlockProviders: Array<{ id: string; name: string }> = []
    let activeProviderType: string = 'passphrase'
    let meta: Record<string, any> | null = null

    if (exists) {
      try {
        meta = this.readVaultMetaFile(targetVaultId)
      } catch {
        meta = null
      }
      if (meta && vaultKindOf(meta) === 'standard') {
        activeProviderType = 'device'
        unlockProviders = []
      } else if (meta && Array.isArray(meta.unlockProviders) && meta.unlockProviders.length > 0) {
        activeProviderType = meta.activeProviderType || 'passphrase'
        unlockProviders = meta.unlockProviders.map((ps: ProviderState) => ({ id: ps.type, name: ps.name }))
      } else {
        // Legacy vault — only passphrase
        unlockProviders = [{ id: 'passphrase', name: 'Master Password' }]
      }
    }

    const info = getCachedUserInfo() ?? null
    const account = getCurrentAccountIdentity(info)
    const listDetail = this.getVaultListAccountDetail()
    const describe = <T extends { id: string }>(v: T) => {
      const kind = this.getVaultKind(v.id)
      const plain_file = isPlainVaultFile(v.id)
      return {
        ...v,
        kind,
        plain_file,
        // A standard vault without a usable device copy for this account (missing, or not
        // unwrappable by this OS account) opens only with its recovery key, if it has one.
        needs_recovery_key: kind === 'standard' && !!account && !hasUsableDeviceCopy(v.id, account),
        has_recovery_key: kind === 'standard' && this.vaultHasRecoveryCopy(v.id),
      }
    }
    const lastActive = account ? getLastActiveVault(accountTag(account)) : null
    const isUnlocked = isCurrentVault && !!this.session
    return {
      exists,
      locked: !isUnlocked,
      isUnlocked,
      autoLockMinutes: this.settings.autoLockMinutes,
      currentVaultId: this.currentVaultId,
      availableVaults: listDetail.vaults.map(describe),
      legacyUnclaimedVaults: listDetail.legacyUnclaimed,
      hiddenForeignVaultCount: listDetail.hiddenForeignCount,
      unlockProviders,
      activeProviderType,
      vaultKind: meta ? vaultKindOf(meta) : undefined,
      hasRecoveryKey: !!meta?.recovery,
      deviceProtectionAvailable: deviceProtectionAvailable(),
      lastActiveVaultId: lastActive && listDetail.vaults.some((v) => v.id === lastActive) ? lastActive : null,
    }
  }

  // ==========================================================================
  // Container Operations
  // ==========================================================================

  /**
   * Create a container (company or identity)
   */
  createContainer(type: Container['type'], name: string, favorite: boolean = false): Container {
    this.ensureUnlocked()
    this.updateActivity()

    const now = Date.now()
    const container: Container = {
      id: this.generateId(),
      type,
      name,
      favorite,
      created_at: now,
      updated_at: now,
    }

    this.db!.prepare(
      'INSERT INTO containers (id, type, name, favorite, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(container.id, container.type, container.name, container.favorite ? 1 : 0, container.created_at, container.updated_at)

    console.log('[VAULT] Created container:', container.id)
    return container
  }

  /**
   * Update a container
   */
  updateContainer(id: string, updates: Partial<Pick<Container, 'name' | 'favorite'>>): Container {
    this.ensureUnlocked()
    this.updateActivity()

    const existing = this.getContainerById(id)
    if (!existing) {
      throw new Error('Container not found')
    }

    const updated: Container = {
      ...existing,
      ...updates,
      updated_at: Date.now(),
    }

    this.db!.prepare(
      'UPDATE containers SET name = ?, favorite = ?, updated_at = ? WHERE id = ?'
    ).run(updated.name, updated.favorite ? 1 : 0, updated.updated_at, id)

    console.log('[VAULT] Updated container:', id)
    return updated
  }

  /**
   * Delete a container (cascades to items)
   */
  deleteContainer(id: string): void {
    this.ensureUnlocked()
    this.updateActivity()

    // Delete associated items first
    this.db!.prepare('DELETE FROM vault_items WHERE container_id = ?').run(id)

    // Delete container
    this.db!.prepare('DELETE FROM containers WHERE id = ?').run(id)

    console.log('[VAULT] Deleted container:', id)
  }

  /**
   * List all containers
   */
  listContainers(): Container[] {
    this.ensureUnlocked()
    this.updateActivity()

    // CRITICAL FIX: .all() is broken, use .get() workaround
    let rows: any[] = []
    
    try {
      console.log('[VAULT] Querying containers using .get() workaround...')
      
      // Get count first
      const countStmt = this.db!.prepare('SELECT COUNT(*) as count FROM containers')
      const countResult = countStmt.get() as any
      const totalRows = countResult?.count || 0
      
      if (totalRows === 0) {
        console.log('[VAULT] No containers found')
        return []
      }
      
      // Fetch rows one by one using LIMIT/OFFSET
      let offset = 0
      while (rows.length < totalRows) {
        const fetchQuery = `SELECT * FROM containers ORDER BY name ASC LIMIT 1 OFFSET ${offset}`
        const fetchStmt = this.db!.prepare(fetchQuery)
        const row = fetchStmt.get()
        
        if (row && typeof row === 'object' && Object.keys(row).length > 0) {
          rows.push(row)
          offset++
        } else {
          break
        }
      }
      
      console.log(`[VAULT] ✅ Found ${rows.length} containers using .get() workaround`)
    } catch (error: any) {
      console.error('[VAULT] Container query failed:', error?.message)
      return []
    }

    return rows.map((row: any) => ({
      id: row.id,
      type: row.type,
      name: row.name,
      favorite: row.favorite === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }))
  }

  /**
   * Get container by ID
   */
  private getContainerById(id: string): Container | null {
    const row = this.db!.prepare('SELECT * FROM containers WHERE id = ?').get(id) as any

    if (!row) {
      return null
    }

    return {
      id: row.id,
      type: row.type,
      name: row.name,
      favorite: row.favorite === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  // ==========================================================================
  // Item Operations
  // ==========================================================================

  /**
   * Create a vault item
   */
  async createItem(item: Omit<VaultItem, 'id' | 'created_at' | 'updated_at'>, tier: VaultTier): Promise<VaultItem> {
    this.ensureUnlocked()
    this.updateActivity()

    // ── Capability check BEFORE any encryption/storage (defense-in-depth) ──
    if (!canAccessCategory(tier, item.category as any, 'write')) {
      throw new Error(`Tier "${tier}" cannot write category "${item.category}"`)
    }
    
    // Ensure database connection is valid before INSERT
    const connectionValid = await this.ensureDbConnection()
    if (!connectionValid) {
      throw new Error('Database connection is invalid')
    }

    const now = Date.now()
    const newItem: VaultItem = {
      ...item,
      id: this.generateId(),
      created_at: now,
      updated_at: now,
    }

    // Determine record_type from category (for capability gating)
    const recordType = LEGACY_CATEGORY_TO_RECORD_TYPE[newItem.category as keyof typeof LEGACY_CATEGORY_TO_RECORD_TYPE] || 'custom'

    // ── Envelope encryption (schema_version = 2) ──
    // Serialize fields, seal with a per-record DEK wrapped by the KEK.
    // AAD binds ciphertext to this vault + record type + schema version.
    const fieldsJson = JSON.stringify(newItem.fields)
    const aad = buildAAD(this.currentVaultId, recordType, ENVELOPE_SCHEMA_VERSION)
    const { wrappedDEK: wrappedRecordDEK, ciphertext } = await sealRecord(fieldsJson, this.session!.kek, aad)

    console.log('[VAULT] Sealed item with envelope encryption:', newItem.id, 'schema_version=2')

    try {
      console.log('[VAULT] 📝 Starting INSERT (envelope v2) for item:', {
        id: newItem.id,
        category: newItem.category,
        record_type: recordType,
        titleLength: newItem.title?.length ?? 0,
      })

      this.db!.exec('BEGIN IMMEDIATE')
      try {
        const stmt = this.db!.prepare(
          `INSERT INTO vault_items
           (id, container_id, category, title, domain, fields_json,
            favorite, created_at, updated_at,
            wrapped_dek, ciphertext, record_type, schema_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )

        stmt.run(
          newItem.id,
          newItem.container_id || null,
          newItem.category,
          newItem.title,
          newItem.domain || null,
          '[]',                         // fields_json = empty (data lives in ciphertext)
          newItem.favorite ? 1 : 0,
          newItem.created_at,
          newItem.updated_at,
          wrappedRecordDEK,             // BLOB
          ciphertext,                   // BLOB
          recordType,
          ENVELOPE_SCHEMA_VERSION,      // 2
        )

        this.db!.exec('COMMIT')
        console.log('[VAULT] ✅ Envelope INSERT committed')

        try {
          this.db!.prepare('PRAGMA wal_checkpoint(PASSIVE)').run()
        } catch (cpError: any) {
          // non-critical
        }
      } catch (txError: any) {
        this.db!.exec('ROLLBACK')
        console.error('[VAULT] ❌ Transaction failed, rolled back:', txError?.message)
        throw txError
      }
    } catch (error: any) {
      console.error('[VAULT] ❌ INSERT failed for item:', newItem.id, error)
      throw new Error(`Failed to save item: ${error?.message || error}`)
    }

    console.log('[VAULT] ✅ Created item successfully:', newItem.id, 'category:', newItem.category)
    return newItem
  }

  /**
   * Update a vault item
   */
  async updateItem(id: string, updates: Partial<Pick<VaultItem, 'title' | 'fields' | 'domain' | 'favorite'>>, tier: VaultTier): Promise<VaultItem> {
    this.ensureUnlocked()
    this.updateActivity()

    // ── Capability check BEFORE any decrypt/re-encrypt ──
    const itemCategory = this.getItemCategory(id)
    if (!canAccessCategory(tier, itemCategory as any, 'write')) {
      throw new Error(`Tier "${tier}" cannot write category "${itemCategory}"`)
    }

    const row = this.getItemRowById(id)
    if (!row) {
      throw new Error('Item not found')
    }

    const existing = this.rowToItem(row)
    const updated: VaultItem = {
      ...existing,
      ...updates,
      updated_at: Date.now(),
    }

    // Invalidate cache for this item
    this.decryptCache.evict(id)

    if (updates.fields) {
      // ── Re-seal with fresh per-record DEK (always writes as v2) ──
      const recordType = LEGACY_CATEGORY_TO_RECORD_TYPE[updated.category as keyof typeof LEGACY_CATEGORY_TO_RECORD_TYPE] || 'custom'
      const aad = buildAAD(this.currentVaultId, recordType, ENVELOPE_SCHEMA_VERSION)
      const fieldsJson = JSON.stringify(updates.fields)
      const { wrappedDEK, ciphertext } = await sealRecord(fieldsJson, this.session!.kek, aad)

      this.db!.prepare(
        `UPDATE vault_items
         SET title = ?, domain = ?, fields_json = ?, favorite = ?, updated_at = ?,
             wrapped_dek = ?, ciphertext = ?, record_type = ?, schema_version = ?
         WHERE id = ?`
      ).run(
        updated.title,
        updated.domain || null,
        '[]',
        updated.favorite ? 1 : 0,
        updated.updated_at,
        wrappedDEK,
        ciphertext,
        recordType,
        ENVELOPE_SCHEMA_VERSION,
        id,
      )
    } else {
      // Metadata-only update (title, domain, favorite) — no re-encryption needed
      this.db!.prepare(
        'UPDATE vault_items SET title = ?, domain = ?, favorite = ?, updated_at = ? WHERE id = ?'
      ).run(
        updated.title,
        updated.domain || null,
        updated.favorite ? 1 : 0,
        updated.updated_at,
        id,
      )
    }

    console.log('[VAULT] Updated item:', id, `(schema_version=${updates.fields ? ENVELOPE_SCHEMA_VERSION : 'unchanged'})`)
    return updated
  }

  /**
   * Delete a vault item
   */
  deleteItem(id: string, tier: VaultTier): void {
    this.ensureUnlocked()
    this.updateActivity()

    // ── Capability check BEFORE any mutation ──
    const itemCategory = this.getItemCategory(id)
    if (!canAccessCategory(tier, itemCategory as any, 'delete')) {
      throw new Error(`Tier "${tier}" cannot delete category "${itemCategory}"`)
    }

    this.decryptCache.evict(id)
    this.db!.prepare('DELETE FROM vault_items WHERE id = ?').run(id)

    console.log('[VAULT] Deleted item:', id)
  }

  /**
   * Get a single item (decrypts fields lazily, per-record).
   * For envelope v2 records: unwraps per-record DEK, decrypts ciphertext.
   * For legacy v1 records: uses HKDF field-level decryption.
   *
   * @param tier  REQUIRED — capability check is performed BEFORE any
   *              cryptographic unwrap (fail-closed).
   */
  async getItem(id: string, tier: VaultTier): Promise<VaultItem> {
    this.ensureUnlocked()
    this.updateActivity()

    const row = this.getItemRowById(id)
    if (!row) {
      throw new Error('Item not found')
    }

    const schemaVersion: number = (row as any).schema_version ?? LEGACY_SCHEMA_VERSION

    // ── Capability check BEFORE any decrypt / unwrap (always enforced) ──
    const cat = row.category as ItemCategory
    if (!canAccessCategory(tier, cat as any, 'read')) {
      throw new Error(`Tier "${tier}" cannot read category "${cat}"`)
    }

    // ── Check decrypt cache ──
    const cached = this.decryptCache.get(id)
    if (cached) {
      const item = this.rowToItem(row)
      item.fields = JSON.parse(cached)
      return item
    }

    // ── Decrypt based on schema version ──
    const item = this.rowToItem(row)

    if (schemaVersion >= ENVELOPE_SCHEMA_VERSION && (row as any).wrapped_dek && (row as any).ciphertext) {
      // Envelope v2: unwrap per-record DEK, decrypt ciphertext
      const wrappedDEK = Buffer.from((row as any).wrapped_dek)
      const ciphertext = Buffer.from((row as any).ciphertext)
      const recordType = (row as any).record_type || 'custom'
      const aad = buildAAD(this.currentVaultId, recordType, schemaVersion)
      item.fields = await openRecord(wrappedDEK, ciphertext, this.session!.kek, aad)
    } else {
      // Legacy v1: HKDF field-level decryption
      item.fields = await this.decryptItemFields(id, item.fields)
    }

    // Cache the decrypted fields
    this.decryptCache.set(id, JSON.stringify(item.fields))

    return item
  }

  /**
   * List items with optional filters.
   *
   * Returns METADATA ONLY for ALL schema versions — `fields` is always
   * an empty array.  The caller must use `getItem(id)` to decrypt a
   * single record on demand (lazy decrypt invariant).
   *
   * Legacy v1 records are queued for opportunistic migration to v2
   * (fire-and-forget) so that future reads are envelope-encrypted.
   */
  async listItems(filters?: {
    container_id?: string
    category?: VaultItem['category']
    favorites_only?: boolean
    limit?: number
    offset?: number
  }, tier?: VaultTier): Promise<VaultItem[]> {
    this.ensureUnlocked()
    this.updateActivity()

    console.log('[VAULT] 📋 listItems called with filters:', filters)

    let query = 'SELECT id, container_id, category, title, domain, favorite, created_at, updated_at, schema_version FROM vault_items WHERE 1=1'
    const params: any[] = []

    if (filters?.container_id) {
      query += ' AND container_id = ?'
      params.push(filters.container_id)
    }

    if (filters?.category) {
      query += ' AND category = ?'
      params.push(filters.category)
    }

    if (filters?.favorites_only) {
      query += ' AND favorite = 1'
    }

    query += ' ORDER BY title ASC'

    if (filters?.limit) {
      query += ' LIMIT ?'
      params.push(filters.limit)
    }

    if (filters?.offset) {
      query += ' OFFSET ?'
      params.push(filters.offset)
    }

    let rows: any[] = []
    try {
      const connectionValid = await this.ensureDbConnection()
      if (!connectionValid) {
        console.error('[VAULT] Database connection invalid')
        return []
      }

      try {
        this.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').run()
      } catch { /* non-critical */ }

      const stmt = this.db.prepare(query)
      rows = params.length > 0 ? stmt.all(...params) : stmt.all()
      console.log(`[VAULT] ✅ Query returned ${rows.length} rows`)

      if (!Array.isArray(rows) || rows.length === 0) return []
    } catch (error: any) {
      console.error('[VAULT] Database query failed:', error?.message)
      return []
    }

    // Map rows → VaultItem.  ALL records return fields=[] (no decrypt).
    const items: VaultItem[] = []
    const v1Ids: string[] = []

    for (const row of rows) {
      const sv: number = row.schema_version ?? LEGACY_SCHEMA_VERSION

      if (sv < ENVELOPE_SCHEMA_VERSION) {
        v1Ids.push(row.id)
      }

      // Metadata only — no decryption for any schema version
      items.push({
        id: row.id,
        container_id: row.container_id || undefined,
        category: row.category,
        title: row.title,
        domain: row.domain || undefined,
        fields: [],   // caller must use getItem(id) for decrypted data
        favorite: row.favorite === 1,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })
    }

    // Opportunistic v1→v2 migration (fire-and-forget, non-blocking)
    if (v1Ids.length > 0) {
      console.log(`[VAULT] 🔄 ${v1Ids.length} legacy v1 record(s) detected — queuing migration`)
      Promise.all(v1Ids.map(id => this.migrateItemToV2(id).catch(err => {
        console.error(`[VAULT] Migration failed for ${id}:`, err?.message)
      })))
    }

    // If tier is provided, filter items by capability (defense-in-depth)
    const filtered = tier
      ? items.filter(i => canAccessCategory(tier, i.category as any, 'read'))
      : items

    console.log(`[VAULT] Listed ${filtered.length} items (category: ${filters?.category || 'all'}, v1_pending: ${v1Ids.length}, tier_filtered: ${tier ? 'yes' : 'no'})`)
    return filtered
  }

  /**
   * Search items by title or domain.
   *
   * Returns METADATA ONLY — `fields` is always an empty array.
   * Caller must use `getItem(id)` to decrypt individual results.
   */
  search(query: string, category?: VaultItem['category'], tier?: VaultTier): VaultItem[] {
    this.ensureUnlocked()
    this.updateActivity()

    const searchTerm = `%${query.toLowerCase()}%`
    let sql = 'SELECT id, container_id, category, title, domain, favorite, created_at, updated_at FROM vault_items WHERE (LOWER(title) LIKE ? OR LOWER(domain) LIKE ?)'
    const params: any[] = [searchTerm, searchTerm]

    if (category) {
      sql += ' AND category = ?'
      params.push(category)
    }

    sql += ' ORDER BY title ASC'

    const rows = this.db!.prepare(sql).all(...params) as any[]

    const items = rows.map((row: any) => ({
      id: row.id,
      container_id: row.container_id || undefined,
      category: row.category,
      title: row.title,
      domain: row.domain || undefined,
      fields: [] as Field[],   // metadata only — use getItem(id) for decrypted fields
      favorite: row.favorite === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }))

    // If tier provided, filter by capability
    return tier
      ? items.filter(i => canAccessCategory(tier, i.category as any, 'read'))
      : items
  }

  /**
   * Get autofill candidates for a domain (capability-gated).
   * Uses getItem() per record to respect envelope encryption and capability checks.
   */
  async getAutofillCandidates(domain: string, tier: VaultTier): Promise<VaultItem[]> {
    this.ensureUnlocked()
    this.updateActivity()

    // ── Capability check: password category requires Pro+ ──
    if (!canAccessCategory(tier, 'password' as any, 'read')) {
      return []
    }

    // ── Strict origin matching ──
    // Parse the current page origin and its registrable domain so we can
    // perform in-app filtering rather than relying on SQL LIKE (which
    // matched substrings and was a security hole).
    const currentOrigin = parseOriginFn(domain)
    const currentReg = currentOrigin
      ? registrableDomainFn(currentOrigin.host)
      : domain.replace(/^(https?:\/\/)?(www\.)?/, '').split('/')[0].toLowerCase()

    // Fetch ALL password items (metadata only — no decrypt).
    // We filter in-app using strict origin matching because the stored
    // `domain` field may be a hostname, a URL, or an origin, and SQL
    // cannot evaluate our multi-factor origin comparison.
    const rows = this.db!.prepare(
      'SELECT id, domain FROM vault_items WHERE category = ? AND domain IS NOT NULL ORDER BY title ASC'
    ).all('password') as any[]

    // Filter rows using strict origin matching
    const matchedIds: string[] = []
    for (const row of rows) {
      const storedDomain: string | undefined = row.domain
      if (!storedDomain) continue

      // Primary: strict origin match
      const result = matchOriginFn(storedDomain, domain, { subdomainPolicy: 'exact' })
      if (result.matches) {
        matchedIds.push(row.id)
        continue
      }

      // Secondary: www-equivalence (stored=www.x, current=x or vice versa)
      const wwwResult = matchOriginFn(storedDomain, domain, { subdomainPolicy: 'exact', allowInsecureSchemeUpgrade: true })
      if (wwwResult.matches) {
        matchedIds.push(row.id)
        continue
      }

      // Tertiary: same registrable domain (legacy loose match for migration).
      // Only include if the stored domain's registrable domain matches.
      const storedOrigin = parseOriginFn(storedDomain)
      if (storedOrigin) {
        const storedReg = registrableDomainFn(storedOrigin.host)
        if (storedReg === currentReg) {
          matchedIds.push(row.id)
        }
      }
    }

    // Decrypt each matched record individually (respects envelope v2 + capability)
    const items: VaultItem[] = []
    for (const id of matchedIds) {
      try {
        items.push(await this.getItem(id, tier))
      } catch {
        // Skip records that fail capability/decrypt
      }
    }
    return items
  }

  /**
   * Get raw database row by ID (no parsing, no decrypt).
   * Returns the row as-is from better-sqlite3, including envelope columns.
   */
  private getItemRowById(id: string): any | null {
    const row = this.db!.prepare('SELECT * FROM vault_items WHERE id = ?').get(id) as any
    return row || null
  }

  /**
   * Return the category of a vault item WITHOUT decrypting any fields.
   * Used by mutation routes (update/delete/meta-set) that need to gate on
   * category but never need plaintext.
   */
  getItemCategory(id: string): string {
    this.ensureUnlocked()
    const row = this.db!.prepare('SELECT category FROM vault_items WHERE id = ?').get(id) as any
    if (!row) throw new Error('Item not found')
    return row.category as string
  }

  /**
   * Convert a raw DB row → VaultItem (parses fields_json, no decryption).
   */
  private rowToItem(row: any): VaultItem {
    let fields: Field[] = []
    try {
      const parsed = row.fields_json ? JSON.parse(row.fields_json) : []
      fields = Array.isArray(parsed) ? parsed.filter((f: any) => f && typeof f === 'object') : []
    } catch {
      fields = []
    }
    return {
      id: row.id,
      container_id: row.container_id || undefined,
      category: row.category,
      title: row.title,
      domain: row.domain || undefined,
      fields,
      favorite: row.favorite === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  // getItemById removed — use getItemRowById() + rowToItem() instead.

  // ==========================================================================
  // Legacy → Envelope Migration
  // ==========================================================================

  /**
   * Migrate a single legacy (v1) record to envelope (v2) format.
   * Called opportunistically on read or explicitly via upgradeVault().
   *
   * 1. Decrypt fields using legacy HKDF approach.
   * 2. Re-encrypt using per-record DEK (envelope).
   * 3. Update the row in-place.
   */
  async migrateItemToV2(id: string): Promise<void> {
    this.ensureUnlocked()

    const row = this.getItemRowById(id)
    if (!row) return
    if ((row.schema_version ?? LEGACY_SCHEMA_VERSION) >= ENVELOPE_SCHEMA_VERSION) return

    // Decrypt with legacy approach
    let fields: Field[] = []
    try {
      const parsed = row.fields_json ? JSON.parse(row.fields_json) : []
      fields = Array.isArray(parsed) ? parsed : []
    } catch { return }

    const decryptedFields = await this.decryptItemFields(id, fields)

    // Re-seal with envelope encryption (AAD-bound)
    const recordType = LEGACY_CATEGORY_TO_RECORD_TYPE[row.category as keyof typeof LEGACY_CATEGORY_TO_RECORD_TYPE] || 'custom'
    const aad = buildAAD(this.currentVaultId, recordType, ENVELOPE_SCHEMA_VERSION)
    const fieldsJson = JSON.stringify(decryptedFields)
    const { wrappedDEK, ciphertext } = await sealRecord(fieldsJson, this.session!.kek, aad)

    this.db!.prepare(
      `UPDATE vault_items
       SET fields_json = '[]', wrapped_dek = ?, ciphertext = ?,
           record_type = ?, schema_version = ?, updated_at = ?
       WHERE id = ?`
    ).run(wrappedDEK, ciphertext, recordType, ENVELOPE_SCHEMA_VERSION, Date.now(), id)

    console.log(`[VAULT] ✅ Migrated item ${id} from v1 → v2 (envelope)`)
  }

  /**
   * Bulk-upgrade all legacy v1 records to envelope v2.
   * Optional — can be triggered by a UI button or admin command.
   * Returns the number of records migrated.
   */
  async upgradeVault(): Promise<number> {
    this.ensureUnlocked()

    const legacyRows = this.db!.prepare(
      'SELECT id FROM vault_items WHERE schema_version IS NULL OR schema_version < ?'
    ).all(ENVELOPE_SCHEMA_VERSION) as any[]

    if (!Array.isArray(legacyRows) || legacyRows.length === 0) {
      console.log('[VAULT] No legacy records to migrate')
      return 0
    }

    console.log(`[VAULT] Upgrading ${legacyRows.length} legacy record(s) to envelope v2...`)

    let migrated = 0
    for (const row of legacyRows) {
      try {
        await this.migrateItemToV2(row.id)
        migrated++
      } catch (err: any) {
        console.error(`[VAULT] Failed to migrate item ${row.id}:`, err?.message)
      }
    }

    console.log(`[VAULT] ✅ Vault upgrade complete: ${migrated}/${legacyRows.length} records migrated`)
    return migrated
  }

  // ==========================================================================
  // Document Vault Operations
  // ==========================================================================

  /**
   * Import a document into the encrypted vault.
   * Delegates to documentService with capability check.
   */
  async importDocument(
    tier: VaultTier,
    filename: string,
    data: Buffer,
    notes?: string,
  ): Promise<DocumentImportResult> {
    this.ensureUnlocked()
    this.updateActivity()
    return importDocument(this.db!, this.session!.kek, tier, filename, data, notes, this.currentVaultId)
  }

  /**
   * Retrieve and decrypt a stored document.
   */
  async getDocument(
    tier: VaultTier,
    documentId: string,
  ): Promise<{ document: VaultDocument; content: Buffer }> {
    this.ensureUnlocked()
    this.updateActivity()
    return getDocument(this.db!, this.session!.kek, tier, documentId, this.currentVaultId)
  }

  /**
   * List all documents (metadata only — no decryption).
   */
  listDocuments(tier: VaultTier): VaultDocument[] {
    this.ensureUnlocked()
    this.updateActivity()
    return listDocuments(this.db!, tier)
  }

  /**
   * Delete a document from the vault.
   */
  deleteDocument(tier: VaultTier, documentId: string): void {
    this.ensureUnlocked()
    this.updateActivity()
    deleteDocument(this.db!, tier, documentId)
  }

  /**
   * Update document metadata (notes/tags).
   */
  updateDocumentMeta(
    tier: VaultTier,
    documentId: string,
    updates: { notes?: string },
  ): VaultDocument {
    this.ensureUnlocked()
    this.updateActivity()
    return updateDocumentMeta(this.db!, tier, documentId, updates)
  }

  // ==========================================================================
  // HS Context Profiles
  // ==========================================================================

  listHsProfiles(tier: VaultTier, includeArchived = false) {
    this.ensureUnlocked()
    this.updateActivity()
    return listProfiles(this.db!, tier, includeArchived)
  }

  getHsProfile(tier: VaultTier, profileId: string) {
    this.ensureUnlocked()
    this.updateActivity()
    return getProfile(this.db!, tier, profileId)
  }

  createHsProfile(tier: VaultTier, input: CreateProfileInput) {
    this.ensureUnlocked()
    this.updateActivity()
    return createProfile(this.db!, tier, input)
  }

  updateHsProfile(tier: VaultTier, profileId: string, updates: UpdateProfileInput) {
    this.ensureUnlocked()
    this.updateActivity()
    const summary = updateProfile(this.db!, tier, profileId, updates)
    if (updates.scope !== undefined) {
      try {
        syncHandshakesForProfile(getLedgerDb(), this.db, profileId)
      } catch (e) {
        console.warn('[VAULT] Could not refresh handshake confidentiality after profile scope change:', e)
      }
    }
    return summary
  }

  archiveHsProfile(tier: VaultTier, profileId: string) {
    this.ensureUnlocked()
    this.updateActivity()
    return archiveProfile(this.db!, tier, profileId)
  }

  deleteHsProfile(tier: VaultTier, profileId: string) {
    this.ensureUnlocked()
    this.updateActivity()
    return deleteProfile(this.db!, tier, profileId)
  }

  duplicateHsProfile(tier: VaultTier, profileId: string) {
    this.ensureUnlocked()
    this.updateActivity()
    return duplicateProfile(this.db!, tier, profileId)
  }

  async uploadHsProfileDocument(
    tier: VaultTier,
    profileId: string,
    filename: string,
    mimeType: string,
    content: Buffer,
    sensitive = false,
    label?: string | null,
    documentType?: string | null,
  ) {
    this.ensureUnlocked()
    this.updateActivity()
    return uploadProfileDocument(this.db!, tier, this.session!.kek, profileId, filename, mimeType, content, sensitive, label, documentType)
  }

  updateHsProfileDocumentMeta(
    tier: VaultTier,
    documentId: string,
    updates: { label?: string | null; document_type?: string | null },
  ) {
    this.ensureUnlocked()
    this.updateActivity()
    return updateProfileDocumentMeta(this.db!, tier, documentId, updates)
  }

  deleteHsProfileDocument(tier: VaultTier, documentId: string) {
    this.ensureUnlocked()
    this.updateActivity()
    return deleteProfileDocument(this.db!, tier, documentId)
  }

  resolveHsProfilesForHandshake(tier: VaultTier, profileIds: string[]) {
    this.ensureUnlocked()
    this.assertContextProfileAccountOrThrow()
    this.updateActivity()
    console.log(
      '[CONTEXT_PROFILE_OWNER_CHECK]',
      JSON.stringify({
        vaultId: this.currentVaultId,
        profileCount: profileIds.length,
        ownerMatches: this.isActiveVaultAccountAlignedWithSession(),
      }),
    )
    return resolveProfilesForHandshake(this.db!, tier, profileIds)
  }

  async requestOriginalDocumentContent(
    tier: VaultTier,
    documentId: string,
    actorUserId: string,
    options: { acknowledgedWarning: boolean; handshakeId?: string | null },
  ) {
    this.ensureUnlocked()
    this.updateActivity()
    return _requestOriginalDocumentContent(this.db!, tier, this.session!.kek, documentId, actorUserId, options)
  }

  /**
   * Owner-direct document download. The vault owner uploaded the file so no
   * consent warning is required — they already hold the KEK.
   * Distinct from requestOriginalDocumentContent which gates access for
   * external receivers via a mandatory warning acknowledgement.
   */
  async getOwnerDocumentContent(tier: VaultTier, documentId: string) {
    this.ensureUnlocked()
    this.updateActivity()
    return getProfileDocumentContent(this.db!, tier, this.session!.kek, documentId)
  }

  getDocumentPageCount(tier: VaultTier, documentId: string): number {
    this.ensureUnlocked()
    this.updateActivity()
    return getDocumentPageCount(this.db!, tier, documentId)
  }

  getDocumentPage(tier: VaultTier, documentId: string, pageNumber: number): string | null {
    this.ensureUnlocked()
    this.updateActivity()
    return getDocumentPage(this.db!, tier, documentId, pageNumber)
  }

  getDocumentPageList(tier: VaultTier, documentId: string): DocumentPageInfo[] {
    this.ensureUnlocked()
    this.updateActivity()
    return getDocumentPageList(this.db!, tier, documentId)
  }

  getDocumentFullText(tier: VaultTier, documentId: string): string | null {
    this.ensureUnlocked()
    this.updateActivity()
    return getDocumentFullText(this.db!, tier, documentId)
  }

  searchDocumentPages(tier: VaultTier, documentId: string, query: string): DocumentSearchMatch[] {
    this.ensureUnlocked()
    this.updateActivity()
    return searchDocumentPages(this.db!, tier, documentId, query)
  }

  // ── BYOK API Key management ────────────────────────────────────────────────

  /** Save (or update) the Anthropic API key, encrypted with the vault KEK. */
  async saveAnthropicApiKey(tier: VaultTier, apiKey: string): Promise<void> {
    this.ensureUnlocked()
    this.updateActivity()
    // Validate before storing — throws with a user-friendly message on failure
    const validation = await _validateAnthropicApiKey(apiKey)
    if (!validation.valid) {
      throw new Error(validation.error ?? 'Invalid API key')
    }
    await _saveAnthropicApiKey(this.db!, this.session!.kek, apiKey)
  }

  /** Returns true if an Anthropic API key is saved (does not decrypt it). */
  hasAnthropicApiKey(_tier: VaultTier): boolean {
    this.ensureUnlocked()
    this.updateActivity()
    return _hasAnthropicApiKey(this.db!)
  }

  /** Delete the stored Anthropic API key. */
  removeAnthropicApiKey(_tier: VaultTier): void {
    this.ensureUnlocked()
    this.updateActivity()
    _removeAnthropicApiKey(this.db!)
  }

  /**
   * Retry Vision API extraction for a previously-failed document.
   * Retrieves the stored API key, decrypts the PDF blob, and fires
   * the Vision job asynchronously. Returns immediately with status='pending'.
   */
  async retryDocumentWithVision(tier: VaultTier, documentId: string): Promise<{ status: 'pending' }> {
    this.ensureUnlocked()
    this.updateActivity()
    const apiKey = await _getAnthropicApiKeyAsync(this.db!, this.session!.kek)
    if (!apiKey) {
      throw new Error('No Anthropic API key configured. Please add your API key first.')
    }
    await retryDocumentWithVision(this.db!, tier, this.session!.kek, documentId, apiKey)
    return { status: 'pending' }
  }

  /**
   * Get Anthropic API key for inbox PDF Vision fallback (BYOK).
   * Returns null if vault is locked or no key is configured.
   */
  async getAnthropicApiKeyForInbox(): Promise<string | null> {
    if (!this.session?.kek || !this.db) return null
    try {
      return await _getAnthropicApiKeyAsync(this.db, this.session.kek)
    } catch {
      return null
    }
  }

  requestLinkOpenApproval(
    linkEntityId: string,
    actorUserId: string,
    options: { acknowledgedWarning: boolean; handshakeId?: string | null },
  ) {
    this.ensureUnlocked()
    this.updateActivity()
    return _requestLinkOpenApproval(this.db!, linkEntityId, actorUserId, options)
  }

  getHsProfileDb() {
    this.ensureUnlocked()
    return this.db!
  }

  // ==========================================================================
  // Item Metadata (meta column) — used by Handshake Context
  // ==========================================================================

  /**
   * Read the `meta` JSON column for a vault item.
   * Returns `null` if the item has no meta or the column is empty.
   */
  getItemMeta(id: string, tier: VaultTier): any | null {
    this.ensureUnlocked()

    // ── Capability check BEFORE reading metadata ──
    const itemCategory = this.getItemCategory(id)
    if (!canAccessCategory(tier, itemCategory as any, 'read')) {
      throw new Error(`Tier "${tier}" cannot read category "${itemCategory}"`)
    }

    const row = this.db!.prepare('SELECT meta FROM vault_items WHERE id = ?').get(id) as any
    if (!row || !row.meta) return null
    try { return JSON.parse(row.meta) } catch { return null }
  }

  /**
   * Write the `meta` JSON column for a vault item.
   * Merges with existing meta (shallow).
   */
  setItemMeta(id: string, meta: Record<string, any>, tier: VaultTier): void {
    this.ensureUnlocked()
    this.updateActivity()

    // Capability check is enforced inside getItemMeta (reads category)
    const existing = this.getItemMeta(id, tier) || {}
    const merged = { ...existing, ...meta }
    const now = Date.now()

    this.db!.prepare(
      'UPDATE vault_items SET meta = ?, updated_at = ? WHERE id = ?'
    ).run(JSON.stringify(merged), now, id)

    console.log(`[VAULT] Updated meta for item ${id}`)
  }

  // ==========================================================================
  // Handshake Context — Binding Policy Evaluation
  // ==========================================================================

  /**
   * Evaluate whether a handshake context item can be attached to a handshake.
   * Reads the binding policy from the item's meta column, then delegates
   * to the pure `canAttachContext` function.
   *
   * @param tier      - User's resolved tier
   * @param itemId    - The handshake_context vault item ID
   * @param target    - The handshake requesting the context
   */
  async evaluateAttach(
    tier: VaultTier,
    itemId: string,
    target: HandshakeTarget,
  ): Promise<AttachEvalResult> {
    this.ensureUnlocked()

    // Read the binding policy from meta (capability check inside getItemMeta)
    const meta = this.getItemMeta(itemId, tier)
    const policy: HandshakeBindingPolicy = meta?.binding_policy || {
      allowed_domains: [],
      handshake_types: [],
      valid_until: null,
      safe_to_share: false,
      step_up_required: false,
    }

    return canAttachContext(tier, policy, target)
  }

  // ==========================================================================
  // Settings
  // ==========================================================================

  /**
   * Update vault settings.
   *
   * Deep-merges autofillSections so callers can update individual
   * section toggles without resetting the others.
   */
  updateSettings(updates: Partial<VaultSettings>): VaultSettings {
    this.ensureUnlocked()
    this.updateActivity()

    this.settings = {
      ...this.settings,
      ...updates,
      autofillSections: {
        ...this.settings.autofillSections,
        ...(updates.autofillSections ?? {}),
      },
    }
    this.saveSettings()

    // Restart autolock timer with new timeout
    if (updates.autoLockMinutes !== undefined) {
      this.startAutoLockTimer()
    }

    console.log('[VAULT] Updated settings:', this.settings)
    return this.settings
  }

  /**
   * Get current settings
   */
  getSettings(): VaultSettings {
    this.ensureUnlocked()
    return { ...this.settings }
  }

  // ==========================================================================
  // CSV Export/Import
  // ==========================================================================

  /**
   * Export vault data to CSV (capability-gated per record).
   */
  async exportCSV(tier: VaultTier): Promise<string> {
    this.ensureUnlocked()
    this.updateActivity()

    const containers = this.listContainers()
    let items = await this.listItems()

    // Filter items by capability — only export what this tier can read
    items = items.filter(i => canAccessCategory(tier, i.category as any, 'read'))

    // Build CSV header
    let csv = 'Type,Container,Title,Domain,Category'

    // Decrypt accessible items to discover field keys
    const decryptedItems: VaultItem[] = []
    for (const item of items) {
      try {
        decryptedItems.push(await this.getItem(item.id, tier))
      } catch {
        // Skip items that fail capability/decrypt (fail-closed)
      }
    }

    const fieldKeys = new Set<string>()
    decryptedItems.forEach((item: VaultItem) => {
      item.fields.forEach((field: any) => fieldKeys.add(field.key))
    })

    fieldKeys.forEach((key) => csv += `,${key}`)
    csv += '\n'

    // Format rows
    const rows = decryptedItems.map((decryptedItem: VaultItem) => {
      const container = decryptedItem.container_id
        ? containers.find((c) => c.id === decryptedItem.container_id)?.name || ''
        : ''

      let row = `"${decryptedItem.category}","${container}","${decryptedItem.title}","${decryptedItem.domain || ''}","${decryptedItem.category}"`

      fieldKeys.forEach((key) => {
        const field = decryptedItem.fields.find((f: Field) => f.key === key)
        const value = field ? field.value.replace(/"/g, '""') : ''
        row += `,"${value}"`
      })

      return row
    })

    csv += rows.join('\n') + '\n'

    console.log(`[VAULT] Exported CSV (${decryptedItems.length} items for tier=${tier})`)
    return csv
  }

  /**
   * Import vault data from CSV (capability-gated per row).
   */
  importCSV(csvData: string, tier: VaultTier): void {
    this.ensureUnlocked()
    this.updateActivity()

    const lines = csvData.split('\n').filter((l) => l.trim())
    if (lines.length < 2) {
      throw new Error('Invalid CSV format')
    }

    const headers = lines[0].split(',').map((h) => h.replace(/"/g, '').trim())

    for (let i = 1; i < lines.length; i++) {
      const values = lines[i].split(',').map((v) => v.replace(/^"|"$/g, '').trim())

      const category = values[headers.indexOf('Category')] as VaultItem['category']
      const containerName = values[headers.indexOf('Container')]
      const title = values[headers.indexOf('Title')]
      const domain = values[headers.indexOf('Domain')]

      // Find or create container
      let container_id: string | undefined
      if (containerName) {
        const existing = this.listContainers().find((c) => c.name === containerName)
        if (existing) {
          container_id = existing.id
        } else {
          const newContainer = this.createContainer('company', containerName)
          container_id = newContainer.id
        }
      }

      // Build fields
      const fields: Field[] = []
      headers.forEach((header, idx) => {
        if (!['Type', 'Container', 'Title', 'Domain', 'Category'].includes(header) && values[idx]) {
          fields.push({
            key: header,
            value: values[idx],
            encrypted: header === 'password' || header === 'card_number' || header === 'cvv',
            type: header === 'password' ? 'password' : 'text',
          })
        }
      })

      this.createItem({
        container_id,
        category,
        title,
        domain,
        fields,
        favorite: false,
      }, tier)
    }

    console.log('[VAULT] Imported CSV data')
  }

  // ==========================================================================
  // Private Helpers
  // ==========================================================================

  /**
   * Ensure vault is unlocked
   */
  private ensureUnlocked(): void {
    if (!this.session || !this.db) {
      throw new Error('Vault is locked')
    }
    if (!this.isActiveVaultAccountAlignedWithSession()) {
      this.lock()
      const e = new Error(VAULT_ACCOUNT_ERROR.MISMATCH_ACTIVE)
      ;(e as any).code = VAULT_ACCOUNT_ERROR.MISMATCH_ACTIVE
      throw e
    }
  }

  private assertContextProfileAccountOrThrow(): void {
    if (!this.isActiveVaultAccountAlignedWithSession()) {
      const e = new Error(VAULT_ACCOUNT_ERROR.MISMATCH_CONTEXT_PROFILE)
      ;(e as any).code = VAULT_ACCOUNT_ERROR.MISMATCH_CONTEXT_PROFILE
      throw e
    }
  }

  /**
   * Ensure database connection is valid and recover if needed
   * This checks if the connection is still working and attempts to recover if broken
   */
  private async ensureDbConnection(): Promise<boolean> {
    if (!this.db || !this.session) {
      console.error('[VAULT] Database or session is null')
      return false
    }

    // If we think connection is valid, test it quickly
    if (this.dbValid) {
      try {
        const testStmt = this.db.prepare('SELECT 1 as test')
        const testResult = testStmt.get()
        if (testResult && (testResult as any).test === 1) {
          return true // Connection is valid
        }
      } catch (error: any) {
        console.warn('[VAULT] Connection test failed, marking as invalid:', error?.code, error?.message)
        this.dbValid = false
      }
    }

    // Connection is invalid or test failed - try to recover
    if (!this.dbValid && this.session) {
      console.log('[VAULT] Attempting to recover database connection...')
      try {
        // Try to reopen the database with the same DEK
        const { openVaultDB } = await import('./db')
        const dek = this.session.vmk
        this.db = await openVaultDB(dek, this.currentVaultId)
        this.dbValid = true
        console.log('[VAULT] ✅ Database connection recovered')
        return true
      } catch (error: any) {
        console.error('[VAULT] ❌ Failed to recover database connection:', error?.message)
        this.dbValid = false
        return false
      }
    }

    return this.dbValid
  }

  /**
   * Update last activity timestamp
   */
  private updateActivity(): void {
    if (this.session) {
      this.session.lastActivity = Date.now()
      this.startAutoLockTimer() // Reset timer
    }
  }

  /**
   * Start or restart autolock timer
   */
  private startAutoLockTimer(): void {
    if (this.autoLockTimer) {
      clearTimeout(this.autoLockTimer)
    }

    // A standard vault has no timer: it stays open while the account is signed in (V4).
    if (this.currentVaultKind === 'standard' || !this.session) {
      this.autoLockTimer = null
      return
    }

    if (this.settings.autoLockMinutes === 0) {
      // Never lock (until sign-out or app exit)
      this.autoLockTimer = null
      return
    }

    const timeoutMs = this.settings.autoLockMinutes * 60 * 1000

    this.autoLockTimer = setTimeout(() => {
      console.log('[VAULT] Autolock timeout reached')
      this.lock()
    }, timeoutMs)
  }

  /**
   * Generate random ID
   */
  private generateId(): string {
    return randomBytes(16).toString('hex')
  }

  /**
   * Generate capability token
   */
  /**
   * Generate a random 32-byte token as a Buffer.
   * The Buffer can be zeroized on lock; hex encoding is deferred to transport.
   */
  private generateToken(): Buffer {
    return randomBytes(32)
  }

  // encryptItemFields removed — envelope v2 uses sealRecord() instead.
  // The legacy HKDF encrypt path is no longer needed (writes are always v2).

  /**
   * Decrypt item fields (legacy v1 HKDF path — used for migration & backwards compat)
   */
  private async decryptItemFields(itemId: string, fields: Field[]): Promise<Field[]> {
    // Ensure fields is an array
    if (!Array.isArray(fields)) {
      console.error('[VAULT] decryptItemFields: fields is not an array:', typeof fields)
      return []
    }
    
    // Handle empty fields array
    if (fields.length === 0) {
      return []
    }
    
    // Ensure all fields are valid before mapping
    const validFields = fields.filter(f => f && typeof f === 'object')
    if (validFields.length !== fields.length) {
      console.warn('[VAULT] Some fields were invalid and filtered out')
    }
    
    const decryptedFields = await Promise.all(validFields.map(async (field) => {
      // Ensure field is an object
      if (!field || typeof field !== 'object') {
        console.error('[VAULT] decryptItemFields: field is not an object:', typeof field)
        return { key: 'unknown', value: '', encrypted: false, type: 'text' } as Field
      }
      
      if (field.encrypted && this.session?.vmk) {
        const fieldKey = deriveFieldKey(this.session.vmk, 'field-encryption', itemId)
        try {
          const decryptedValue = await decryptField(field.value, fieldKey)
          return { ...field, value: decryptedValue }
        } catch (error) {
          console.error('[VAULT] Failed to decrypt field')
          return { ...field, value: '[DECRYPTION FAILED]' }
        } finally {
          zeroize(fieldKey)
        }
      }
      return field
    }))
    return decryptedFields
  }

  /**
   * Load vault metadata from database (raw, without DEK)
   * Falls back to reading from database if file doesn't exist
   */
  private loadVaultMetaRaw(vaultId: string = 'default'): {
    salt: Buffer
    wrappedDEK: Buffer
    kdfParams: KDFParams
    providerStates: ProviderState[]
    activeProviderType: UnlockProviderType
  } {
    const metaPath = getVaultMetaPath(vaultId)
    
    // Try to read from file first
    if (fsExistsSync(metaPath)) {
      try {
        const metaData = JSON.parse(readFileSync(metaPath, 'utf-8'))
        return {
          salt: Buffer.from(metaData.salt, 'base64'),
          wrappedDEK: Buffer.from(metaData.wrappedDEK, 'base64'),
          kdfParams: metaData.kdfParams,
          // Additive: existing meta files without provider fields default gracefully
          providerStates: metaData.unlockProviders || [],
          activeProviderType: (metaData.activeProviderType || 'passphrase') as UnlockProviderType,
        }
      } catch (error) {
        console.warn('[VAULT] Failed to read metadata file, will try database:', error)
      }
    }
    
    // File doesn't exist - this is a critical error
    console.error('[VAULT] CRITICAL: Metadata file not found:', metaPath)
    console.error('[VAULT] This vault was created but metadata file was not saved.')
    console.error('[VAULT] The vault database exists but cannot be unlocked without metadata.')
    
    throw new Error('Vault metadata file is missing. The vault was created but the metadata file was not saved properly. Please delete the vault database and create a new vault. Location: ' + metaPath)
  }

  /** Default settings (source of truth for missing-field migration). */
  private static readonly DEFAULT_SETTINGS: VaultSettings = {
    autoLockMinutes: 30,
    autofillEnabled: true,
    autofillSections: {
      login: true,
      identity: true,
      company: true,
      custom: true,
    },
  }

  /**
   * Load settings from database.
   *
   * Migration-safe: merges stored settings with defaults so that
   * new fields (e.g., autofillEnabled, autofillSections) are
   * populated on first load from an older vault that doesn't have them.
   */
  private loadSettings(): void {
    try {
      const row = this.db!.prepare('SELECT value FROM vault_meta WHERE key = ?').get('settings') as any

      if (row) {
        const stored = JSON.parse(Buffer.from(row.value).toString('utf-8'))
        // Deep-merge: defaults ← stored, so new keys get their default values
        this.settings = {
          ...VaultService.DEFAULT_SETTINGS,
          ...stored,
          autofillSections: {
            ...VaultService.DEFAULT_SETTINGS.autofillSections,
            ...(stored.autofillSections ?? {}),
          },
        }
      }
    } catch (error) {
      // Use defaults if not found
      console.log('[VAULT] Using default settings')
    }
  }

  /**
   * Save settings to database
   */
  private saveSettings(): void {
    const now = Date.now()
    this.db!.prepare(
      'INSERT OR REPLACE INTO vault_meta (key, value, updated_at) VALUES (?, ?, ?)'
    ).run('settings', Buffer.from(JSON.stringify(this.settings)), now)
  }

  /**
   * Clean up old unlock attempts (older than 1 minute)
   */
  private cleanupUnlockAttempts(): void {
    const oneMinuteAgo = Date.now() - 60000
    this.unlockAttempts = this.unlockAttempts.filter((ts) => ts > oneMinuteAgo)
  }

  /**
   * Validate extension token
   */
  validateToken(token: string): boolean {
    if (!this.session || !this.session.extensionToken) return false
    // Token is stored as Buffer; incoming token is hex string from transport.
    // Convert incoming hex to Buffer for constant-time comparison.
    const incomingBuf = Buffer.from(token, 'hex')
    const storedBuf = this.session.extensionToken
    if (incomingBuf.length !== storedBuf.length) {
      // Run a dummy comparison to avoid leaking length info via timing
      try { timingSafeEqual(storedBuf, storedBuf) } catch { /* ignore */ }
      return false
    }
    return timingSafeEqual(storedBuf, incomingBuf)
  }

  /**
   * Get the Vault Session Binding Token (VSBT) for the current session.
   * Returns null when the vault is locked.
   *
   * SECURITY: The returned value must NEVER be logged or persisted to disk.
   */
  getSessionToken(): string | null {
    if (!this.session?.extensionToken) return null
    // Convert from internal Buffer to hex string only at transport boundary
    return this.session.extensionToken.toString('hex')
  }
}

// Singleton instance
export const vaultService = new VaultService()


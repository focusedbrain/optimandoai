/**
 * Privacy block values for handshake offerings (sender side).
 *
 * Sources, per field:
 *   storage_place        the sending account's real relay settings (P2PConfig), see
 *                        {@link storagePlaceFromP2PConfig}
 *   everything else      configuration: the bundled defaults in privacyOfferingDefaults.json
 *                        (every text marked [DRAFT]; no legal wording lives in code), overridden
 *                        per field by `privacy-offering.json` in Electron userData (path
 *                        overridable with WRDESK_PRIVACY_OFFERING_FILE).
 *
 * Settings the account does not have yet and that are therefore read from configuration:
 * storage_period_basis/storage_period_days, controller_name, privacy_contact, objection_contact,
 * purpose, legal_basis, notice_text/notice_version, terms_text/terms_version. They are listed in
 * {@link PRIVACY_SETTINGS_FROM_CONFIG} and edited in Settings -> "Privacy information for your
 * offerings" (item I), which writes the same file through {@link savePrivacyOfferingConfig}.
 *
 * notice_hash and terms_hash are computed here (SHA-256 hex of the UTF-8 text); they are never
 * configured by hand. The terms text itself is not sent, only terms_version and terms_hash.
 *
 * When a block is attached (H1): always for a public offering; for a mutual agreement only when
 * the side turns on "Attach privacy information"; never for an internal connection. The plan does
 * not decide. A block is never built from draft values (sending guard, item I).
 */
import fs from 'fs'
import path from 'path'
import { app } from 'electron'
import defaults from './privacyOfferingDefaults.json'
import {
  sha256HexUtf8,
  validatePrivacyBlock,
  PRIVACY_STORAGE_PERIOD_BASES,
  type HandshakeKindForPrivacy,
  type PrivacyBlock,
  type PrivacyStoragePeriodBasis,
  type PrivacyStoragePlace,
} from '../handshake/privacyBlock'

export const PRIVACY_OFFERING_FILE_ENV = 'WRDESK_PRIVACY_OFFERING_FILE'
export const PRIVACY_OFFERING_FILE_NAME = 'privacy-offering.json'

/** Values that should be account settings but are read from configuration for now. */
export const PRIVACY_SETTINGS_FROM_CONFIG = [
  'storage_period_basis',
  'storage_period_days',
  'controller_name',
  'privacy_contact',
  'objection_contact',
  'purpose',
  'legal_basis',
  'notice_text',
  'notice_version',
  'terms_text',
  'terms_version',
] as const

export interface PrivacyOfferingConfig {
  controller_name: string
  privacy_contact: string
  objection_contact: string
  purpose: string
  legal_basis: string
  /** G2: default 'connection_lifetime'; storage_period_days applies only to 'fixed_days'. */
  storage_period_basis: PrivacyStoragePeriodBasis
  storage_period_days: number
  notice_version: string
  notice_text: string
  terms_version: string
  terms_text: string
}

type ConfigKey = keyof PrivacyOfferingConfig

const STRING_KEYS: ConfigKey[] = [
  'controller_name',
  'privacy_contact',
  'objection_contact',
  'purpose',
  'legal_basis',
  'notice_version',
  'notice_text',
  'terms_version',
  'terms_text',
]

export const PRIVACY_OFFERING_DEFAULTS: Readonly<PrivacyOfferingConfig> = Object.freeze({
  controller_name: defaults.controller_name,
  privacy_contact: defaults.privacy_contact,
  objection_contact: defaults.objection_contact,
  purpose: defaults.purpose,
  legal_basis: defaults.legal_basis,
  storage_period_basis: defaults.storage_period_basis as PrivacyStoragePeriodBasis,
  storage_period_days: defaults.storage_period_days,
  notice_version: defaults.notice_version,
  notice_text: defaults.notice_text,
  terms_version: defaults.terms_version,
  terms_text: defaults.terms_text,
})

function configFilePath(): string | null {
  const fromEnv = process.env[PRIVACY_OFFERING_FILE_ENV]?.trim()
  if (fromEnv) return fromEnv
  try {
    return path.join(app.getPath('userData'), PRIVACY_OFFERING_FILE_NAME)
  } catch {
    return null
  }
}

/**
 * Merge an override object over the defaults, field by field. Values of the wrong type are
 * ignored (the default stays); validation of the resulting block happens in privacyBlock.ts.
 */
export function mergePrivacyOfferingConfig(override: unknown, base: PrivacyOfferingConfig = PRIVACY_OFFERING_DEFAULTS): PrivacyOfferingConfig {
  const out: PrivacyOfferingConfig = { ...base }
  if (!override || typeof override !== 'object' || Array.isArray(override)) return out
  const o = override as Record<string, unknown>
  for (const key of STRING_KEYS) {
    if (typeof o[key] === 'string') (out as unknown as Record<string, unknown>)[key] = o[key]
  }
  if (typeof o.storage_period_days === 'number') out.storage_period_days = o.storage_period_days
  if ((PRIVACY_STORAGE_PERIOD_BASES as readonly unknown[]).includes(o.storage_period_basis)) {
    out.storage_period_basis = o.storage_period_basis as PrivacyStoragePeriodBasis
  } else if (o.storage_period_basis === undefined && typeof o.storage_period_days === 'number') {
    // A file written before G2 that sets a period keeps meaning that period.
    out.storage_period_basis = 'fixed_days'
  }
  return out
}

export function loadPrivacyOfferingConfig(): PrivacyOfferingConfig {
  const file = configFilePath()
  if (!file) return { ...PRIVACY_OFFERING_DEFAULTS }
  try {
    if (!fs.existsSync(file)) return { ...PRIVACY_OFFERING_DEFAULTS }
    return mergePrivacyOfferingConfig(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (err) {
    console.warn('[privacy-offering] ignoring unreadable config file:', (err as Error)?.message ?? err)
    return { ...PRIVACY_OFFERING_DEFAULTS }
  }
}

/** Relay settings that decide where an offering's messages are stored in transit. */
export interface RelaySettingsForPrivacy {
  use_coordination: boolean
  coordination_url?: string | null
  relay_mode: 'local' | 'remote' | 'disabled'
  relay_url?: string | null
}

/**
 * storage_place from the account's relay settings, in the order getEffectiveRelayEndpoint uses:
 * the provider's coordination relay, then a user-configured remote relay, else direct delivery
 * (relay disabled, or the device's own P2P server).
 */
export function storagePlaceFromP2PConfig(cfg: RelaySettingsForPrivacy): PrivacyStoragePlace {
  if (cfg.use_coordination && cfg.coordination_url?.trim()) return 'provider_relay'
  if (cfg.relay_mode === 'remote' && cfg.relay_url?.trim()) return 'own_relay'
  return 'direct'
}

/** Assemble the block (unvalidated; the caller validates with checkOfferingPrivacy). */
export function buildPrivacyBlock(cfg: PrivacyOfferingConfig, storagePlace: PrivacyStoragePlace): PrivacyBlock {
  return {
    controller_name: cfg.controller_name,
    privacy_contact: cfg.privacy_contact,
    purpose: cfg.purpose as PrivacyBlock['purpose'],
    legal_basis: cfg.legal_basis as PrivacyBlock['legal_basis'],
    // G2: connection_lifetime carries no day count; fixed_days carries it as before.
    ...(cfg.storage_period_basis === 'connection_lifetime'
      ? { storage_period_basis: 'connection_lifetime' as const }
      : { storage_period_basis: 'fixed_days' as const, storage_period_days: cfg.storage_period_days }),
    storage_place: storagePlace,
    objection_contact: cfg.objection_contact,
    notice_text: cfg.notice_text,
    notice_version: cfg.notice_version,
    notice_hash: sha256HexUtf8(cfg.notice_text),
    terms_version: cfg.terms_version,
    terms_hash: sha256HexUtf8(cfg.terms_text),
  }
}

/** Marker of placeholder text: never sent in a block (sending guard, item I). */
export const PRIVACY_DRAFT_TEXT_MARKER = '[DRAFT]'
/** Placeholder version: never sent in a block. */
export const PRIVACY_DRAFT_VERSION = 'draft-0'

/** Settings fields that still hold draft values ("[DRAFT]" text, or version "draft-0"). */
export function privacyOfferingDraftFields(cfg: PrivacyOfferingConfig): string[] {
  const out: string[] = []
  for (const key of STRING_KEYS) {
    const v = (cfg as unknown as Record<string, unknown>)[key]
    if (typeof v === 'string' && v.includes(PRIVACY_DRAFT_TEXT_MARKER)) out.push(key)
  }
  for (const key of ['notice_version', 'terms_version'] as const) {
    if (cfg[key].trim() === PRIVACY_DRAFT_VERSION && !out.includes(key)) out.push(key)
  }
  return out
}

/** User-facing text of the sending guard (item I). */
export const PRIVACY_DRAFT_GUARD_MESSAGE =
  'Your privacy information still holds draft values. Open "Privacy information for your offerings" in Settings and complete it before attaching it.'

/**
 * Validate a settings object as the block it would produce (storage_place does not affect
 * validity; 'direct' stands in). Returns the first problem, or null.
 */
export function validatePrivacyOfferingConfig(cfg: PrivacyOfferingConfig): { reason: string; field?: string } | null {
  if (!(PRIVACY_STORAGE_PERIOD_BASES as readonly unknown[]).includes(cfg.storage_period_basis)) {
    return { reason: 'privacy: storage_period_basis: not in the list', field: 'storage_period_basis' }
  }
  if (typeof cfg.terms_text !== 'string' || cfg.terms_text.trim().length === 0) {
    return { reason: 'privacy: terms_text: must not be empty', field: 'terms_text' }
  }
  const check = validatePrivacyBlock(buildPrivacyBlock(cfg, 'direct'))
  return check.ok ? null : { reason: check.reason, field: check.field }
}

export type SavePrivacyOfferingResult =
  | { ok: true; config: PrivacyOfferingConfig; draft_fields: string[] }
  | { ok: false; reason: string; field?: string }

/**
 * Item I: persist the editor's values to the same file the sender reads. Only the settings
 * fields are written (hashes are always computed, never stored). Refused when the values would
 * not form a valid block; draft values are allowed to be saved (they only block sending).
 */
export function savePrivacyOfferingConfig(input: unknown): SavePrivacyOfferingResult {
  const merged = mergePrivacyOfferingConfig(input, loadPrivacyOfferingConfig())
  if (input && typeof input === 'object' && (input as Record<string, unknown>).storage_period_basis !== undefined
      && !(PRIVACY_STORAGE_PERIOD_BASES as readonly unknown[]).includes((input as Record<string, unknown>).storage_period_basis)) {
    return { ok: false, reason: 'privacy: storage_period_basis: not in the list', field: 'storage_period_basis' }
  }
  const problem = validatePrivacyOfferingConfig(merged)
  if (problem) return { ok: false, ...problem }
  const file = configFilePath()
  if (!file) return { ok: false, reason: 'The settings folder is not available.' }
  const toWrite: Record<string, unknown> = {}
  for (const key of PRIVACY_SETTINGS_FROM_CONFIG) toWrite[key] = merged[key]
  if (merged.storage_period_basis === 'connection_lifetime') delete toWrite.storage_period_days
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(toWrite, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch (err) {
    return { ok: false, reason: `Could not save the privacy settings: ${(err as Error)?.message ?? String(err)}` }
  }
  const saved = loadPrivacyOfferingConfig()
  return { ok: true, config: saved, draft_fields: privacyOfferingDraftFields(saved) }
}

export type PrivacyBlockForHandshakeResult =
  | { ok: true; block: PrivacyBlock | null }
  | { ok: false; code: 'PRIVACY_SETTINGS_DRAFT'; error: string; draft_fields: string[] }
  | { ok: false; code: 'PRIVACY_SETTINGS_INVALID'; error: string; field?: string }

/**
 * H1 on send: the block this side attaches to its own core, by kind.
 *   internal          never (whatever the switch says)
 *   public_offering   always (the publisher sets it; the acceptor of one never attaches)
 *   mutual            only when `attach` (the "Attach privacy information" switch) is on
 * When a block would be attached, draft values refuse it before any capsule is built (item I);
 * when none is attached, nothing here can block the handshake.
 */
export function privacyBlockForHandshake(
  kind: HandshakeKindForPrivacy,
  attach: boolean,
  relay: RelaySettingsForPrivacy,
  cfg: PrivacyOfferingConfig = loadPrivacyOfferingConfig(),
): PrivacyBlockForHandshakeResult {
  if (kind === 'internal') return { ok: true, block: null }
  if (kind === 'mutual' && attach !== true) return { ok: true, block: null }
  const draft = privacyOfferingDraftFields(cfg)
  if (draft.length > 0) return { ok: false, code: 'PRIVACY_SETTINGS_DRAFT', error: PRIVACY_DRAFT_GUARD_MESSAGE, draft_fields: draft }
  const problem = validatePrivacyOfferingConfig(cfg)
  if (problem) {
    return {
      ok: false,
      code: 'PRIVACY_SETTINGS_INVALID',
      error: `Your privacy information is not valid (${problem.reason}). Open "Privacy information for your offerings" in Settings to correct it.`,
      field: problem.field,
    }
  }
  return { ok: true, block: buildPrivacyBlock(cfg, storagePlaceFromP2PConfig(relay)) }
}

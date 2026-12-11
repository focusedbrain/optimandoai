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
 * storage_period_days, controller_name, privacy_contact, objection_contact, purpose,
 * legal_basis, notice_text/notice_version, terms_text/terms_version. They are listed in
 * {@link PRIVACY_SETTINGS_FROM_CONFIG}.
 *
 * notice_hash and terms_hash are computed here (SHA-256 hex of the UTF-8 text); they are never
 * configured by hand. The terms text itself is not sent, only terms_version and terms_hash.
 */
import fs from 'fs'
import path from 'path'
import { app } from 'electron'
import defaults from './privacyOfferingDefaults.json'
import { sha256HexUtf8, type PrivacyBlock, type PrivacyStoragePlace } from '../handshake/privacyBlock'

export const PRIVACY_OFFERING_FILE_ENV = 'WRDESK_PRIVACY_OFFERING_FILE'
export const PRIVACY_OFFERING_FILE_NAME = 'privacy-offering.json'

/** Values that should be account settings but are read from configuration for now. */
export const PRIVACY_SETTINGS_FROM_CONFIG = [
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
  /** Attach the block to offerings of every plan, not only where it is required. */
  attach_for_all_plans: boolean
  controller_name: string
  privacy_contact: string
  objection_contact: string
  purpose: string
  legal_basis: string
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
  attach_for_all_plans: defaults.attach_for_all_plans,
  controller_name: defaults.controller_name,
  privacy_contact: defaults.privacy_contact,
  objection_contact: defaults.objection_contact,
  purpose: defaults.purpose,
  legal_basis: defaults.legal_basis,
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
  if (typeof o.attach_for_all_plans === 'boolean') out.attach_for_all_plans = o.attach_for_all_plans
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
    storage_period_days: cfg.storage_period_days,
    storage_place: storagePlace,
    objection_contact: cfg.objection_contact,
    notice_text: cfg.notice_text,
    notice_version: cfg.notice_version,
    notice_hash: sha256HexUtf8(cfg.notice_text),
    terms_version: cfg.terms_version,
    terms_hash: sha256HexUtf8(cfg.terms_text),
  }
}

/**
 * The block for a new offering, or null when none is attached: attached when the plan requires
 * it, or for every plan when the configuration says so. Never attached to an internal offering
 * (profile internal_device), whatever the plan or attach_for_all_plans say.
 */
export function privacyBlockForOffering(
  plan: string,
  relay: RelaySettingsForPrivacy,
  requiredPlans: ReadonlySet<string>,
  cfg: PrivacyOfferingConfig = loadPrivacyOfferingConfig(),
  opts: { internal?: boolean } = {},
): PrivacyBlock | null {
  if (opts.internal === true) return null
  if (!requiredPlans.has(plan) && !cfg.attach_for_all_plans) return null
  return buildPrivacyBlock(cfg, storagePlaceFromP2PConfig(relay))
}

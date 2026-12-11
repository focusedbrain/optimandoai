/**
 * Privacy block of a handshake offering (v4 initiate core only).
 *
 * The block is a member of the signed initiate core (`core.privacy`), so the existing WR-SIG/1
 * signature covers it. It carries information about the sender's processing, for display to the
 * receiver. It is not a consent step and it never changes what accepting means.
 *
 * Rules enforced here (the one place that defines the lists and limits):
 *   - Every value is plain text or a value from a fixed list. No markup, no control characters
 *     other than line breaks and tabs in notice_text, no bidirectional override characters.
 *   - The block has exactly the fields below; an unknown field (a URL field, for example) refuses
 *     the block. The system exchanges no links: a web address inside a text field is display text
 *     only, and nothing in this block is ever fetched, resolved or opened.
 *   - notice_hash is SHA-256 (hex) of the UTF-8 bytes of notice_text and must match it.
 *   - terms_hash is SHA-256 (hex) of the terms document the sender refers to; the document itself
 *     is not part of the block, so only the format is checked.
 *   - Plan rule: tierSignals.plan "publisher" requires the complete block, at creation and at
 *     verification. Any other plan: the block is optional, but validated if present.
 *   - Internal connections (same principal, handshake_type "internal", profile internal_device)
 *     never carry the block: both ends belong to one account, no third party is involved and no
 *     separate privacy agreement applies. The sender never attaches it (privacyBlockForOffering)
 *     and the plan rule does not require it; a block an older sender attached is still validated
 *     but never shown or hashed into the preview (connectOfferStaging).
 *   - Verification fails closed: there are no defaults on the receiving side.
 */
import { createHash } from 'node:crypto'
import { wireDeclaresSamePrincipal } from './samePrincipalWire'

/** Purposes an offering may declare. The single definition of this list. */
export const PRIVACY_PURPOSES = [
  'business_communication',
  'contract_performance',
  'document_exchange',
  'customer_support',
  'service_delivery',
] as const

export const PRIVACY_LEGAL_BASES = ['contract', 'legal_obligation', 'legitimate_interest', 'consent'] as const

export const PRIVACY_STORAGE_PLACES = ['provider_relay', 'own_relay', 'direct'] as const

export type PrivacyPurpose = (typeof PRIVACY_PURPOSES)[number]
export type PrivacyLegalBasis = (typeof PRIVACY_LEGAL_BASES)[number]
export type PrivacyStoragePlace = (typeof PRIVACY_STORAGE_PLACES)[number]

export interface PrivacyBlock {
  controller_name: string
  privacy_contact: string
  purpose: PrivacyPurpose
  legal_basis: PrivacyLegalBasis
  storage_period_days: number
  storage_place: PrivacyStoragePlace
  objection_contact: string
  notice_text: string
  notice_version: string
  notice_hash: string
  terms_version: string
  terms_hash: string
}

/** The four values a formed handshake keeps (step 5). */
export interface PrivacyRecordValues {
  notice_version: string
  notice_hash: string
  terms_version: string
  terms_hash: string
}

export const PRIVACY_TEXT_LIMITS = {
  controller_name: 200,
  privacy_contact: 320,
  objection_contact: 320,
  notice_text: 2000,
  notice_version: 64,
  terms_version: 64,
} as const

/** Largest storage period accepted (100 years); 0 means "not stored beyond delivery". */
export const PRIVACY_MAX_STORAGE_DAYS = 36500

export const PRIVACY_BLOCK_FIELDS: readonly (keyof PrivacyBlock)[] = [
  'controller_name',
  'privacy_contact',
  'purpose',
  'legal_basis',
  'storage_period_days',
  'storage_place',
  'objection_contact',
  'notice_text',
  'notice_version',
  'notice_hash',
  'terms_version',
  'terms_hash',
]

/** Plans for which the complete block is required. */
export const PRIVACY_REQUIRED_PLANS: ReadonlySet<string> = new Set(['publisher'])

const HEX64 = /^[0-9a-f]{64}$/
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
/** C0/C1 controls except TAB and LF (notice_text only), DEL. */
const CONTROL_MULTILINE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/
const CONTROL_SINGLELINE = /[\u0000-\u001F\u007F-\u009F]/
/** Bidirectional embedding/override/isolate controls and zero-width characters. */
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/
/** Markup: angle brackets are never needed in these texts. */
const MARKUP = /[<>]/

export function sha256HexUtf8(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

export type PrivacyCheck = { ok: true; block: PrivacyBlock | null } | { ok: false; reason: string; field?: string }

function plainText(value: unknown, field: string, max: number, multiline: boolean): string | null {
  if (typeof value !== 'string') return `${field}: must be a string`
  if (value.trim().length === 0) return `${field}: must not be empty`
  if (value.length > max) return `${field}: longer than ${max} characters`
  if ((multiline ? CONTROL_MULTILINE : CONTROL_SINGLELINE).test(value)) return `${field}: control characters are not allowed`
  if (INVISIBLE.test(value)) return `${field}: invisible or direction control characters are not allowed`
  if (MARKUP.test(value)) return `${field}: markup is not allowed`
  return null
}

/**
 * Validate a privacy block. `null`/`undefined` is "absent"; anything else must be a complete,
 * valid block with exactly the defined fields. Returns the block unchanged on success.
 */
export function validatePrivacyBlock(raw: unknown): PrivacyCheck {
  if (raw === undefined || raw === null) return { ok: true, block: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'privacy: must be an object' }
  const b = raw as Record<string, unknown>
  for (const key of Object.keys(b)) {
    if (!(PRIVACY_BLOCK_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: `privacy: unknown field ${key}`, field: key }
    }
  }
  for (const key of PRIVACY_BLOCK_FIELDS) {
    if (!(key in b) || b[key] === undefined || b[key] === null) {
      return { ok: false, reason: `privacy: missing field ${key}`, field: key }
    }
  }
  const textFields: Array<[keyof typeof PRIVACY_TEXT_LIMITS, boolean]> = [
    ['controller_name', false],
    ['privacy_contact', false],
    ['objection_contact', false],
    ['notice_text', true],
    ['notice_version', false],
    ['terms_version', false],
  ]
  for (const [field, multiline] of textFields) {
    const err = plainText(b[field], field, PRIVACY_TEXT_LIMITS[field], multiline)
    if (err) return { ok: false, reason: `privacy: ${err}`, field }
  }
  for (const field of ['notice_version', 'terms_version'] as const) {
    if (!VERSION.test(b[field] as string)) return { ok: false, reason: `privacy: ${field}: invalid version format`, field }
  }
  if (!(PRIVACY_PURPOSES as readonly unknown[]).includes(b.purpose)) {
    return { ok: false, reason: 'privacy: purpose: not in the list', field: 'purpose' }
  }
  if (!(PRIVACY_LEGAL_BASES as readonly unknown[]).includes(b.legal_basis)) {
    return { ok: false, reason: 'privacy: legal_basis: not in the list', field: 'legal_basis' }
  }
  if (!(PRIVACY_STORAGE_PLACES as readonly unknown[]).includes(b.storage_place)) {
    return { ok: false, reason: 'privacy: storage_place: not in the list', field: 'storage_place' }
  }
  const days = b.storage_period_days
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > PRIVACY_MAX_STORAGE_DAYS) {
    return { ok: false, reason: `privacy: storage_period_days: integer 0..${PRIVACY_MAX_STORAGE_DAYS} required`, field: 'storage_period_days' }
  }
  for (const field of ['notice_hash', 'terms_hash'] as const) {
    if (typeof b[field] !== 'string' || !HEX64.test(b[field] as string)) {
      return { ok: false, reason: `privacy: ${field}: SHA-256 hex required`, field }
    }
  }
  if (sha256HexUtf8(b.notice_text as string) !== b.notice_hash) {
    return { ok: false, reason: 'privacy: notice_hash does not match notice_text', field: 'notice_hash' }
  }
  return { ok: true, block: b as unknown as PrivacyBlock }
}

/** Plan of an offering core or flat capsule (`tierSignals.plan`), or null. */
export function offeringPlan(coreOrCapsule: Record<string, unknown> | null | undefined): string | null {
  const ts = coreOrCapsule?.tierSignals as Record<string, unknown> | undefined
  return ts && typeof ts.plan === 'string' ? ts.plan : null
}

/**
 * The offering rule: the plan decides whether the block is required; a present block is always
 * validated. Used at creation (flat capsule) and at verification (signed core).
 */
/** An internal (same-principal) offering: no privacy block applies. */
export function isInternalOffering(coreOrCapsule: Record<string, unknown> | null | undefined): boolean {
  return wireDeclaresSamePrincipal(coreOrCapsule as { handshake_type?: unknown } | null | undefined)
}

export function checkOfferingPrivacy(coreOrCapsule: Record<string, unknown> | null | undefined): PrivacyCheck {
  const plan = offeringPlan(coreOrCapsule)
  const raw = coreOrCapsule?.privacy
  const check = validatePrivacyBlock(raw)
  if (!check.ok) return check
  if (check.block === null && !isInternalOffering(coreOrCapsule) && plan !== null && PRIVACY_REQUIRED_PLANS.has(plan)) {
    return { ok: false, reason: `privacy: block required for plan ${plan}`, field: 'privacy' }
  }
  return check
}

export function privacyRecordValues(block: PrivacyBlock): PrivacyRecordValues {
  return {
    notice_version: block.notice_version,
    notice_hash: block.notice_hash,
    terms_version: block.terms_version,
    terms_hash: block.terms_hash,
  }
}

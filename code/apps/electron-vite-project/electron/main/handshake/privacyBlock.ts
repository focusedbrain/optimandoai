/**
 * Privacy block of a handshake (v4 initiate core, and since H2 optionally the v4 accept core).
 *
 * The block is a member of a signed core (`core.privacy`), so the existing WR-SIG/1 signature
 * covers it. It carries information about the signing side's own processing of the other side's
 * data, for display to the other side. It is not a consent step and it never changes what
 * accepting means.
 *
 * Rules enforced here (the one place that defines the lists and limits):
 *   - Every value is plain text or a value from a fixed list. No markup, no control characters
 *     other than line breaks and tabs in notice_text, no bidirectional override characters.
 *   - The block has exactly the fields below; an unknown field (a URL field, for example) refuses
 *     the block. The system exchanges no links: a web address inside a text field is display text
 *     only, and nothing in this block is ever fetched, resolved or opened.
 *   - storage_period_basis (optional, additive) says how long received data is kept:
 *       'connection_lifetime' — while the connection exists, deleted after revocation;
 *                                storage_period_days must then be absent;
 *       'fixed_days'          — storage_period_days (integer 0..36500) applies.
 *     A block without the field reads as 'fixed_days' (every block signed before the field
 *     existed), so existing signed offers keep their bytes, hashes and signatures and keep
 *     validating. A storage period never ends or suspends the handshake and never prompts a
 *     renewal: it bounds data retention only.
 *   - notice_hash is SHA-256 (hex) of the UTF-8 bytes of notice_text and must match it.
 *   - terms_hash is SHA-256 (hex) of the terms document the sender refers to; the document itself
 *     is not part of the block, so only the format is checked.
 *   - Rule by KIND of handshake (H1), never by plan, at creation and at verification:
 *       public offering   (initiate core offering_kind "public_offering"): the initiator's block
 *                          is REQUIRED; the acceptor supplies none.
 *       mutual agreement  (neither internal nor public): no block by default; each side MAY
 *                          attach its own (initiate core, accept core), validated when present;
 *                          a missing block never blocks the handshake.
 *       internal          (same principal, handshake_type "internal", profile internal_device):
 *                          NEVER a block, on either core; one is refused.
 *   - BINDING NOTE (approved 2026-12-11): offering_kind is self-declared by the sender, so it must
 *     never be the only signal for a public offering. When a path that builds or receives public
 *     offerings is implemented (WR Code resolution, publisher catalog), the receiver must classify
 *     by entry path as well: anything arriving through a publisher path is a public offering
 *     whether or not the field is set, and a missing block is refused. Until such a path exists,
 *     the field plus the receive-side enforcement here is the whole rule.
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

/** How long received data is kept. The single definition of this list. */
export const PRIVACY_STORAGE_PERIOD_BASES = ['connection_lifetime', 'fixed_days'] as const
export type PrivacyStoragePeriodBasis = (typeof PRIVACY_STORAGE_PERIOD_BASES)[number]

export type PrivacyPurpose = (typeof PRIVACY_PURPOSES)[number]
export type PrivacyLegalBasis = (typeof PRIVACY_LEGAL_BASES)[number]
export type PrivacyStoragePlace = (typeof PRIVACY_STORAGE_PLACES)[number]

export interface PrivacyBlock {
  controller_name: string
  privacy_contact: string
  purpose: PrivacyPurpose
  legal_basis: PrivacyLegalBasis
  /** Absent → read as 'fixed_days' (blocks signed before the field existed). */
  storage_period_basis?: PrivacyStoragePeriodBasis
  /** Required for 'fixed_days' (and when the basis is absent); absent for 'connection_lifetime'. */
  storage_period_days?: number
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

/** Fields every block carries. */
export const PRIVACY_BLOCK_FIELDS: readonly (keyof PrivacyBlock)[] = [
  'controller_name',
  'privacy_contact',
  'purpose',
  'legal_basis',
  'storage_place',
  'objection_contact',
  'notice_text',
  'notice_version',
  'notice_hash',
  'terms_version',
  'terms_hash',
]

/** Fields whose presence depends on storage_period_basis (see validatePrivacyBlock). */
export const PRIVACY_BLOCK_STORAGE_FIELDS: readonly (keyof PrivacyBlock)[] = ['storage_period_basis', 'storage_period_days']

/** The basis a block declares; a block without the field reads as 'fixed_days'. */
export function storagePeriodBasisOf(block: Pick<PrivacyBlock, 'storage_period_basis'>): PrivacyStoragePeriodBasis {
  return block.storage_period_basis === 'connection_lifetime' ? 'connection_lifetime' : 'fixed_days'
}

/** The one value of the initiate core's offering_kind field (absent = not a public offering). */
export const OFFERING_KIND_PUBLIC = 'public_offering' as const

/** Kind of handshake, for the privacy rule. */
export type HandshakeKindForPrivacy = 'public_offering' | 'mutual' | 'internal'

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
    if (
      !(PRIVACY_BLOCK_FIELDS as readonly string[]).includes(key) &&
      !(PRIVACY_BLOCK_STORAGE_FIELDS as readonly string[]).includes(key)
    ) {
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
  const basis = b.storage_period_basis
  if (basis !== undefined && !(PRIVACY_STORAGE_PERIOD_BASES as readonly unknown[]).includes(basis)) {
    return { ok: false, reason: 'privacy: storage_period_basis: not in the list', field: 'storage_period_basis' }
  }
  if (basis === 'connection_lifetime') {
    if ('storage_period_days' in b) {
      return {
        ok: false,
        reason: 'privacy: storage_period_days: not allowed with storage_period_basis connection_lifetime',
        field: 'storage_period_days',
      }
    }
  } else {
    // 'fixed_days', or absent (read as 'fixed_days'): unchanged rule.
    const days = b.storage_period_days
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > PRIVACY_MAX_STORAGE_DAYS) {
      return { ok: false, reason: `privacy: storage_period_days: integer 0..${PRIVACY_MAX_STORAGE_DAYS} required`, field: 'storage_period_days' }
    }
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

/** An internal (same-principal) handshake: no privacy block applies. */
export function isInternalOffering(coreOrCapsule: Record<string, unknown> | null | undefined): boolean {
  return wireDeclaresSamePrincipal(coreOrCapsule as { handshake_type?: unknown } | null | undefined)
}

/**
 * Kind of an initiate core or flat initiate capsule. offering_kind is self-declared: see the
 * binding note at the top of this file. An invalid offering_kind is reported by
 * checkOfferingPrivacy; here it reads as not public.
 */
export function offeringKindOf(coreOrCapsule: Record<string, unknown> | null | undefined): HandshakeKindForPrivacy {
  if (isInternalOffering(coreOrCapsule)) return 'internal'
  if (coreOrCapsule?.offering_kind === OFFERING_KIND_PUBLIC) return 'public_offering'
  return 'mutual'
}

/**
 * The initiate rule (H1). Used at creation (flat capsule) and at verification (signed core).
 * The plan does not decide; the kind does.
 */
export function checkOfferingPrivacy(coreOrCapsule: Record<string, unknown> | null | undefined): PrivacyCheck {
  const declared = coreOrCapsule?.offering_kind
  if (declared !== undefined && declared !== OFFERING_KIND_PUBLIC) {
    return { ok: false, reason: 'privacy: offering_kind: not in the list', field: 'offering_kind' }
  }
  if (declared === OFFERING_KIND_PUBLIC && isInternalOffering(coreOrCapsule)) {
    return { ok: false, reason: 'privacy: an internal connection cannot be a public offering', field: 'offering_kind' }
  }
  const check = validatePrivacyBlock(coreOrCapsule?.privacy)
  if (!check.ok) return check
  const kind = offeringKindOf(coreOrCapsule)
  if (kind === 'internal' && check.block !== null) {
    return { ok: false, reason: 'privacy: an internal connection carries no privacy block', field: 'privacy' }
  }
  if (kind === 'public_offering' && check.block === null) {
    return { ok: false, reason: 'privacy: a public offering requires the privacy block', field: 'privacy' }
  }
  return check
}

/**
 * The accept rule (H2): the acceptor's own block, optional, only for a mutual agreement.
 * `initiateKind` is the kind of the initiate this accept answers (from the local record: the
 * accept core itself does not repeat it). offering_kind never appears on an accept.
 */
export function checkAcceptPrivacy(
  acceptCoreOrCapsule: Record<string, unknown> | null | undefined,
  initiateKind: HandshakeKindForPrivacy,
): PrivacyCheck {
  if (acceptCoreOrCapsule?.offering_kind !== undefined) {
    return { ok: false, reason: 'privacy: offering_kind only on an initiate', field: 'offering_kind' }
  }
  const check = validatePrivacyBlock(acceptCoreOrCapsule?.privacy)
  if (!check.ok) return check
  if (check.block !== null && initiateKind === 'internal') {
    return { ok: false, reason: 'privacy: an internal connection carries no privacy block', field: 'privacy' }
  }
  if (check.block !== null && initiateKind === 'public_offering') {
    return { ok: false, reason: 'privacy: the receiver of a public offering supplies no privacy block', field: 'privacy' }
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

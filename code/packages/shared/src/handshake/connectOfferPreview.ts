/**
 * What an accept dialog (desktop app and extension) shows for a staged Connect
 * offer.
 *
 * Built only from the preview object main hashed (`buildConnectOfferPreview`);
 * the accept returns that object's `preview_hash` and consent refuses any other
 * preview (HC5). What the user reads here is therefore what consent pins.
 */

export interface ConnectOfferPreviewPayload {
  preview: Record<string, unknown>
  preview_hash: string
}

export interface ConnectOfferPreviewRow {
  label: string
  value: string
}

const PROFILE_LABELS: Record<string, string> = {
  internal_device: 'Pairing with your own device',
  legacy_v0: 'Handshake',
  private_personal: 'Personal handshake',
  org_internal: 'Within an organization',
  org_cross: 'Between organizations',
  pbeap_publisher: 'Publisher offer',
}

const PREVIEW_HASH_RE = /^[0-9a-f]{64}$/

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** ISO instant → `YYYY-MM-DD HH:MM UTC`; anything else is returned unchanged. */
export function formatPreviewInstant(iso: string): string {
  const t = Date.parse(iso)
  if (!iso || Number.isNaN(t)) return iso
  return `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function externalProcessingLabel(v: string): string {
  if (v === '' || v === 'none') return 'Not allowed'
  if (v === 'local_only') return 'Local processing only'
  return v
}

/** Validated payload from a pending-list record, or null when it carries none. */
export function readConnectOfferPreview(raw: unknown): ConnectOfferPreviewPayload | null {
  const o = obj(raw)
  const hash = str(o.preview_hash)
  if (!PREVIEW_HASH_RE.test(hash)) return null
  const preview = obj(o.preview)
  if (Object.keys(preview).length === 0) return null
  return { preview, preview_hash: hash }
}

export function connectOfferPreviewRows(payload: ConnectOfferPreviewPayload): ConnectOfferPreviewRow[] {
  const p = payload.preview
  const bound = obj(p.bound_definition)
  const entry = obj(p.entry)
  const rows: ConnectOfferPreviewRow[] = []

  rows.push({ label: 'From', value: str(bound.sender_email) || '(no e-mail address)' })
  rows.push({ label: 'To', value: str(bound.receiver_email) || '(no e-mail address)' })
  const profileId = str(bound.profile_id)
  rows.push({ label: 'Kind', value: PROFILE_LABELS[profileId] ?? (profileId ? `Handshake (${profileId})` : 'Handshake') })

  const wrCode = str(entry.wr_code_canonical)
  if (wrCode) {
    rows.push({ label: 'WR Code', value: wrCode })
    rows.push({ label: 'Publisher domain', value: bound.publisher_domain_verified === true ? 'Verified' : 'Not verified' })
    const statement = str(entry.value_statement)
    if (statement) rows.push({ label: 'Offer', value: statement })
  }

  const scopes = Array.isArray(p.scopes) ? p.scopes.filter((s): s is string => typeof s === 'string' && s.trim() !== '') : []
  rows.push({ label: 'Context scopes', value: scopes.length > 0 ? scopes.join(', ') : 'None' })
  rows.push({ label: 'Outside processing', value: externalProcessingLabel(str(p.external_processing)) })
  rows.push({ label: 'Two-way sharing', value: p.reciprocal_allowed === true ? 'Allowed' : 'Not allowed' })

  const sessionEnds = str(p.session_bound_expires_at)
  if (sessionEnds) rows.push({ label: 'Session offer ends', value: formatPreviewInstant(sessionEnds) })
  const expires = str(p.expires_at)
  if (expires) rows.push({ label: 'Request expires', value: formatPreviewInstant(expires) })

  return rows
}

/** Shown instead of privacy information for an internal connection (profile internal_device). */
export const INTERNAL_CONNECTION_NOTE =
  'Internal connection between your own devices under one account. No third party is involved; no separate privacy agreement applies.'

/** The offer is an internal connection between devices of one account (profile internal_device). */
export function connectOfferIsInternal(payload: ConnectOfferPreviewPayload | null | undefined): boolean {
  if (!payload) return false
  return str(obj(payload.preview.bound_definition).profile_id) === 'internal_device'
}

/** G3: shown in both accept dialogs and the send overview. */
export const CONNECTION_NO_EXPIRY_NOTE = 'This connection does not expire. It stays active until one side revokes it.'

/** G3: why a signed row cannot be edited by the receiver (J). */
export const SIGNED_BY_SENDER_NOTE = 'Signed by the sender. To change this, the sender must send a new request.'

/** The offer declares itself a public offering (signed core offering_kind, hashed into the preview). */
export function connectOfferIsPublicOffering(payload: ConnectOfferPreviewPayload | null | undefined): boolean {
  if (!payload) return false
  return str(payload.preview.offering_kind) === 'public_offering'
}

/** Read-only privacy information of one side, as the dialogs and the handshake detail show it. */
export interface ConnectOfferPrivacyInfo {
  /** "Privacy information from the sender" (public offering) or "... from <party>". */
  title: string
  rows: ConnectOfferPreviewRow[]
  /** G3: "Data storage: ..." line. */
  storage_line: string
  /** Plain text; render as text with line breaks kept, never as markup or links. */
  notice_text: string
}

/** `legitimate_interest` → `Legitimate interest` (list values are defined in desktop main only). */
function listValueLabel(v: string): string {
  const s = v.replace(/_/g, ' ')
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s
}

/** G2/G3: the storage value of a block (a block without storage_period_basis reads as fixed_days). */
export function privacyStorageValue(block: Record<string, unknown>): string {
  if (block.storage_period_basis === 'connection_lifetime') {
    return 'for as long as this connection exists; deleted after it is revoked.'
  }
  const days = typeof block.storage_period_days === 'number' ? block.storage_period_days : null
  return days === null ? '' : `${days} ${days === 1 ? 'day' : 'days'}.`
}

/** G3: "Data storage: for as long as ..." or "Data storage: N days." */
export function privacyStorageLine(block: Record<string, unknown>): string {
  const v = privacyStorageValue(block)
  return v ? `Data storage: ${v}` : ''
}

/**
 * Format one side's signed block for display (any surface). Null when there is none. The
 * block was validated in main from a signed core; this only formats it. Nothing here is
 * fetched, resolved or made clickable.
 */
export function privacyBlockDisplay(raw: unknown, title: string): ConnectOfferPrivacyInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const b = raw as Record<string, unknown>
  const rows: ConnectOfferPreviewRow[] = [
    { label: 'Controller', value: str(b.controller_name) },
    { label: 'Privacy contact', value: str(b.privacy_contact) },
    { label: 'Purpose', value: listValueLabel(str(b.purpose)) },
    { label: 'Legal basis', value: listValueLabel(str(b.legal_basis)) },
    { label: 'Data storage', value: privacyStorageValue(b) },
    { label: 'Storage place', value: listValueLabel(str(b.storage_place)) },
    { label: 'Objection contact', value: str(b.objection_contact) },
    { label: 'Notice version', value: str(b.notice_version) },
    { label: 'Notice SHA-256', value: str(b.notice_hash) },
    { label: 'Terms version', value: str(b.terms_version) },
    { label: 'Terms SHA-256', value: str(b.terms_hash) },
  ]
  return { title, rows, storage_line: privacyStorageLine(b), notice_text: typeof b.notice_text === 'string' ? b.notice_text : '' }
}

/** Section title for a side's block (H3). */
export function privacySectionTitle(publicOffering: boolean, party: string): string {
  if (publicOffering) return 'Privacy information from the sender'
  return `Privacy information from ${party.trim() || 'the other side'}`
}

/**
 * The initiator's privacy block from the hashed preview (`preview.privacy`), or null when the
 * offer carries none or is an internal connection (H3). Public offering: "from the sender";
 * mutual agreement: "from <sender>".
 */
export function connectOfferPrivacyInfo(payload: ConnectOfferPreviewPayload): ConnectOfferPrivacyInfo | null {
  // Internal connection: no privacy section (the dialogs show INTERNAL_CONNECTION_NOTE instead).
  if (connectOfferIsInternal(payload)) return null
  const sender = str(obj(payload.preview.bound_definition).sender_email)
  return privacyBlockDisplay(payload.preview.privacy, privacySectionTitle(connectOfferIsPublicOffering(payload), sender))
}

/** Human copy for the consent refusals the accept can return for a staged offer. */
export function connectOfferConsentErrorCopy(reason: unknown): string | null {
  if (reason === 'PREVIEW_HASH_MISMATCH') {
    return 'This request changed after you opened it. Close this dialog, open the request again and review it before accepting.'
  }
  if (reason === 'PREVIEW_HASH_REQUIRED') {
    return 'Open the handshake request again and review it before accepting.'
  }
  if (reason === 'OFFER_NOT_CONSENTABLE') {
    return 'This request can no longer be accepted. It may have expired or been answered already.'
  }
  return null
}

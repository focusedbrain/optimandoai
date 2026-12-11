/**
 * Item I — the privacy settings editor's data shape and labels, shared by the extension and the
 * desktop app. The values, lists and limits come from desktop main (privacyBlock.ts and
 * config/privacyOffering.ts are the single definitions); this file only names and labels them.
 * Hashes are computed in main and shown read-only, never typed.
 */

export type PrivacyStoragePeriodBasisValue = 'connection_lifetime' | 'fixed_days'

export interface PrivacySettingsValues {
  storage_period_basis: PrivacyStoragePeriodBasisValue
  storage_period_days: number
  controller_name: string
  privacy_contact: string
  objection_contact: string
  purpose: string
  legal_basis: string
  notice_text: string
  notice_version: string
  terms_text: string
  terms_version: string
}

export interface PrivacySettingsPayload {
  success: true
  config: PrivacySettingsValues
  /** Fields that still hold "[DRAFT]" text or version "draft-0". */
  draft_fields: string[]
  valid: boolean
  problem: string | null
  problem_field: string | null
  computed: { notice_hash: string; terms_hash: string }
  lists: { purpose: string[]; legal_basis: string[]; storage_period_basis: string[] }
  limits: Record<string, number>
}

export type PrivacySettingsResult = PrivacySettingsPayload | { success: false; error: string; field?: string | null }

/** Title of the editor and of its Settings entry. */
export const PRIVACY_SETTINGS_TITLE = 'Privacy information for your offerings'

/** Button text wherever the editor is offered. */
export const OPEN_PRIVACY_SETTINGS_LABEL = 'Open privacy settings'

/** Label of the per-side switch (H1/H2). */
export const ATTACH_PRIVACY_LABEL = 'Attach privacy information'

/** Shown next to the switch while the settings hold draft values (item I). */
export const ATTACH_PRIVACY_DRAFT_HINT =
  'Your privacy information still holds draft values. Complete it before you can attach it.'

/** One-time notice on the initiator when the acceptor attached a block (H2). */
export const OTHER_SIDE_ATTACHED_PRIVACY_NOTICE = 'The other side attached privacy information'

/** Marker for an unconfigured value in overviews (J). */
export const NOT_CONFIGURED = 'Not configured'

export const PRIVACY_FIELD_LABELS: Record<keyof PrivacySettingsValues, string> = {
  controller_name: 'Controller',
  privacy_contact: 'Privacy contact',
  objection_contact: 'Objection contact',
  purpose: 'Purpose',
  legal_basis: 'Legal basis',
  storage_period_basis: 'Data storage',
  storage_period_days: 'Storage period (days)',
  notice_version: 'Notice version',
  notice_text: 'Privacy notice',
  terms_version: 'Terms version',
  terms_text: 'Terms',
}

/** `legitimate_interest` → `Legitimate interest`. */
export function privacyListLabel(v: string): string {
  const s = String(v ?? '').replace(/_/g, ' ')
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s
}

export function storageBasisLabel(v: string): string {
  if (v === 'connection_lifetime') return 'For as long as the connection exists'
  if (v === 'fixed_days') return 'A fixed number of days'
  return v
}

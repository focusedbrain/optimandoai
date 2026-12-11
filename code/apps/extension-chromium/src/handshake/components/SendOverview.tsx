/**
 * J — the send form's overview: what will be sent, in the same terms the receiver sees.
 *
 * Built on every render from the form's current state (sendOverviewRows is a pure function), so
 * any edit rebuilds it before sending; there is no stale overview. Each editable row has a
 * pencil that opens the matching control or the privacy editor (item I). Unconfigured values
 * are marked "Not configured" with the pencil next to them.
 */
import React from 'react'
import {
  CONNECTION_NO_EXPIRY_NOTE,
  INTERNAL_CONNECTION_NOTE,
  privacyStorageLine,
  privacyStorageValue,
} from '@shared/handshake/connectOfferPreview'
import {
  NOT_CONFIGURED,
  PRIVACY_FIELD_LABELS,
  privacyListLabel,
  type PrivacySettingsPayload,
} from '@shared/handshake/privacySettings'

export type SendOverviewEditTarget =
  | 'recipient'
  | 'pairing_code'
  | 'delivery'
  | 'context'
  | 'attach_privacy'
  | 'privacy_editor'

export interface SendOverviewRow {
  key: string
  label: string
  value: string
  /** The value is missing or still a draft: shown as "Not configured". */
  notConfigured?: boolean
  /** Where the pencil leads; absent: not editable here. */
  edit?: SendOverviewEditTarget
}

export interface SendOverviewInput {
  isInternal: boolean
  recipientEmail: string
  recipientLocked: boolean
  pairingCode: string
  deviceName: string
  deviceRole: string
  deliveryLabel: string
  contextSummary: string
  policyLabel: string
  attachPrivacy: boolean
  privacy: PrivacySettingsPayload | null
}

/** J: one line for the overview's Context row. */
export function sendContextSummary(c: { profiles: number; adhoc: boolean; message: boolean }): string {
  const parts: string[] = []
  if (c.profiles > 0) parts.push(`${c.profiles} vault ${c.profiles === 1 ? 'profile' : 'profiles'}`)
  if (c.adhoc) parts.push('ad-hoc context')
  if (c.message) parts.push('a message')
  return parts.length > 0 ? parts.join(', ') : 'None'
}

/** J: the overview's AI processing row (read-only here; set where the policy is chosen). */
export function sendPolicyLabel(
  p: { ai_processing_mode?: string } | { cloud_ai?: boolean; internal_ai?: boolean } | undefined,
): string {
  if (!p) return ''
  const mode = (p as { ai_processing_mode?: string }).ai_processing_mode
  if (mode === 'none') return 'No AI processing'
  if (mode === 'local_only') return 'Local AI only'
  if (mode === 'internal_and_cloud') return 'Local and cloud AI'
  const b = p as { cloud_ai?: boolean; internal_ai?: boolean }
  if (b.cloud_ai) return 'Local and cloud AI'
  if (b.internal_ai) return 'Local AI only'
  if (b.cloud_ai === false && b.internal_ai === false) return 'No AI processing'
  return ''
}

const PRIVACY_OVERVIEW_FIELDS = ['controller_name', 'privacy_contact', 'purpose', 'legal_basis', 'notice_version', 'terms_version'] as const

/** The overview rows for the form's current state (pure). */
export function sendOverviewRows(s: SendOverviewInput): SendOverviewRow[] {
  const rows: SendOverviewRow[] = []
  rows.push({
    key: 'kind',
    label: 'Kind',
    value: s.isInternal ? 'Internal connection between your own devices' : 'Agreement between two parties',
  })
  const to = s.recipientEmail.trim()
  rows.push({
    key: 'recipient',
    label: 'To',
    value: to || NOT_CONFIGURED,
    notConfigured: !to,
    ...(s.recipientLocked ? {} : { edit: 'recipient' as const }),
  })
  if (s.isInternal) {
    rows.push({
      key: 'pairing_code',
      label: 'Pairing code of the other device',
      value: s.pairingCode.length === 6 ? s.pairingCode : NOT_CONFIGURED,
      notConfigured: s.pairingCode.length !== 6,
      edit: 'pairing_code',
    })
    const device = [s.deviceName.trim(), s.deviceRole.trim()].filter(Boolean).join(' · ')
    rows.push({ key: 'this_device', label: 'This device', value: device || NOT_CONFIGURED, notConfigured: !device })
  }
  rows.push({ key: 'delivery', label: 'Delivery', value: s.deliveryLabel, edit: 'delivery' })
  rows.push({ key: 'context', label: 'Context', value: s.contextSummary, edit: 'context' })
  if (s.policyLabel) rows.push({ key: 'policy', label: 'AI processing', value: s.policyLabel })

  if (s.isInternal) return rows

  rows.push({
    key: 'attach_privacy',
    label: 'Privacy information',
    value: s.attachPrivacy ? 'Attached (read-only for the receiver)' : 'Not attached',
    edit: 'attach_privacy',
  })
  if (s.attachPrivacy && s.privacy) {
    const draft = new Set(s.privacy.draft_fields)
    for (const f of PRIVACY_OVERVIEW_FIELDS) {
      const raw = String(s.privacy.config[f] ?? '')
      const isList = f === 'purpose' || f === 'legal_basis'
      rows.push({
        key: `privacy_${f}`,
        label: PRIVACY_FIELD_LABELS[f],
        value: draft.has(f) || !raw.trim() ? NOT_CONFIGURED : isList ? privacyListLabel(raw) : raw,
        notConfigured: draft.has(f) || !raw.trim(),
        edit: 'privacy_editor',
      })
    }
    rows.push({
      key: 'privacy_storage',
      label: 'Data storage',
      value: privacyStorageValue(s.privacy.config as unknown as Record<string, unknown>),
      edit: 'privacy_editor',
    })
  }
  return rows
}

/** The lines under the rows (G3, H3). */
export function sendOverviewLines(s: SendOverviewInput): string[] {
  const lines: string[] = []
  if (s.isInternal) lines.push(INTERNAL_CONNECTION_NOTE)
  if (!s.isInternal && s.attachPrivacy && s.privacy) {
    const line = privacyStorageLine(s.privacy.config as unknown as Record<string, unknown>)
    if (line) lines.push(line)
  }
  lines.push(CONNECTION_NO_EXPIRY_NOTE)
  return lines
}

export function PencilButton({ label, onClick, testId }: { label: string; onClick: () => void; testId: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      aria-label={`Edit ${label}`}
      title={`Edit ${label}`}
      style={{
        border: 'none',
        background: 'transparent',
        cursor: 'pointer',
        padding: '0 4px',
        fontSize: '12px',
        lineHeight: 1,
        color: 'inherit',
      }}
    >
      ✎
    </button>
  )
}

export function SendOverview({
  input,
  onEdit,
  colors,
}: {
  input: SendOverviewInput
  onEdit: (target: SendOverviewEditTarget) => void
  colors: { text: string; muted: string; border: string; noteBg: string; warn: string }
}) {
  const rows = sendOverviewRows(input)
  const lines = sendOverviewLines(input)
  return (
    <section
      aria-label="What will be sent"
      data-testid="send-overview"
      style={{ border: `1px solid ${colors.border}`, borderRadius: '8px', padding: '10px 12px', background: colors.noteBg }}
    >
      <div style={{ fontSize: '11px', fontWeight: 700, color: colors.muted, marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '0.4px' }}>
        What will be sent
      </div>
      <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: '12px', rowGap: '4px', fontSize: '12px' }}>
        {rows.map((r) => (
          <React.Fragment key={r.key}>
            <dt style={{ color: colors.muted, fontWeight: 600 }}>{r.label}</dt>
            <dd data-testid={`send-overview-row-${r.key}`} style={{ margin: 0, color: r.notConfigured ? colors.warn : colors.text, overflowWrap: 'anywhere' }}>
              {r.value}
              {r.edit && <PencilButton label={r.label} onClick={() => onEdit(r.edit!)} testId={`send-overview-edit-${r.key}`} />}
            </dd>
          </React.Fragment>
        ))}
      </dl>
      {lines.map((l) => (
        <div
          key={l}
          data-testid={l === INTERNAL_CONNECTION_NOTE ? 'send-overview-internal-note' : 'send-overview-line'}
          style={{ marginTop: '6px', fontSize: '12px', color: colors.text, lineHeight: 1.45 }}
        >
          {l}
        </div>
      ))}
    </section>
  )
}

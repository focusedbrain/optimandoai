/**
 * Pieces both accept dialogs (extension and desktop) share for H2/H3, G3 and J:
 *
 *   OfferPrivacySection   the other side's signed block, read-only, titled by kind (H3)
 *   AcceptOverviewLines   "Data storage: ..." (when a block is attached) and "This connection
 *                         does not expire ..." (G3)
 *   SignedRowsNote        why the other side's rows cannot be edited here (J)
 *   AcceptorSideOverview  the acceptor's own fields, each with a pencil (J)
 *
 * Everything shown from the offer comes from the preview main hashed; nothing here changes what
 * is hashed or adds a consent step.
 */
import React from 'react'
import {
  CONNECTION_NO_EXPIRY_NOTE,
  SIGNED_BY_SENDER_NOTE,
  connectOfferIsInternal,
  connectOfferIsPublicOffering,
  type ConnectOfferPreviewPayload,
  type ConnectOfferPrivacyInfo,
} from '@shared/handshake/connectOfferPreview'
import { NOT_CONFIGURED } from '@shared/handshake/privacySettings'
import { PencilButton } from './SendOverview'

export type AcceptOfferKind = 'internal' | 'public_offering' | 'mutual'

/** Kind of the offer being accepted, as the dialog knows it (record flag or hashed preview). */
export function acceptOfferKind(offerPreview: ConnectOfferPreviewPayload | null, isInternal: boolean): AcceptOfferKind {
  if (isInternal || connectOfferIsInternal(offerPreview)) return 'internal'
  if (connectOfferIsPublicOffering(offerPreview)) return 'public_offering'
  return 'mutual'
}

export interface AcceptColors {
  text: string
  muted: string
  border: string
  background: string
  warn: string
}

const dlStyle: React.CSSProperties = {
  margin: 0,
  display: 'grid',
  gridTemplateColumns: 'max-content 1fr',
  columnGap: '12px',
  rowGap: '4px',
  fontSize: '12px',
  lineHeight: 1.45,
}

export function SignedRowsNote({ color }: { color: string }) {
  return (
    <div data-testid="signed-by-sender-note" style={{ fontSize: '11px', color, marginBottom: '6px' }}>
      {SIGNED_BY_SENDER_NOTE}
    </div>
  )
}

/** G3: shown in the overview of both accept dialogs. */
export function AcceptOverviewLines({ info, colors, style }: { info: ConnectOfferPrivacyInfo | null; colors: AcceptColors; style?: React.CSSProperties }) {
  const lines = [...(info?.storage_line ? [info.storage_line] : []), CONNECTION_NO_EXPIRY_NOTE]
  return (
    <div data-testid="accept-overview-lines" style={{ fontSize: '12px', lineHeight: 1.45, color: colors.text, ...style }}>
      {lines.map((l) => (
        <div key={l} data-testid="accept-overview-line">
          {l}
        </div>
      ))}
    </div>
  )
}

/** H3: the other side's signed block, read-only. */
export function OfferPrivacySection({
  info,
  colors,
  style,
  testId = 'connect-offer-privacy',
  note = SIGNED_BY_SENDER_NOTE,
}: {
  info: ConnectOfferPrivacyInfo
  colors: AcceptColors
  style?: React.CSSProperties
  testId?: string
  /** Why the rows are read-only (default: signed by the sender). */
  note?: string
}) {
  return (
    <section aria-label={info.title} data-testid={testId} style={style}>
      <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '2px', color: colors.text }}>{info.title}</div>
      <div data-testid={`${testId}-readonly-note`} style={{ fontSize: '11px', color: colors.muted, marginBottom: '6px' }}>
        {note}
      </div>
      <dl style={dlStyle}>
        {info.rows.map((row) => (
          <React.Fragment key={row.label}>
            <dt style={{ color: colors.muted, fontWeight: 600 }}>{row.label}</dt>
            <dd style={{ margin: 0, color: colors.text, overflowWrap: 'anywhere' }}>{row.value}</dd>
          </React.Fragment>
        ))}
      </dl>
      <div
        data-testid={`${testId}-notice`}
        style={{
          marginTop: '8px',
          maxHeight: '140px',
          overflowY: 'auto',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
          fontSize: '12px',
          lineHeight: 1.45,
          color: colors.text,
        }}
      >
        {info.notice_text}
      </div>
    </section>
  )
}

export type AcceptorEditTarget = 'device_name' | 'device_role' | 'policy' | 'context' | 'attach_privacy'

export interface AcceptorSideInput {
  kind: AcceptOfferKind
  deviceName: string
  deviceRole: string
  policyLabel: string
  /** Label of the policy row (default "AI processing"). */
  policyRowLabel?: string
  contextSummary: string
  attachPrivacy: boolean
}

export interface AcceptorSideRow {
  key: AcceptorEditTarget
  label: string
  value: string
  notConfigured?: boolean
}

/** J: the acceptor's own fields (pure). Only these carry pencils in the accept dialog. */
export function acceptorSideRows(s: AcceptorSideInput): AcceptorSideRow[] {
  const rows: AcceptorSideRow[] = []
  if (s.kind === 'internal') {
    rows.push({ key: 'device_name', label: 'This device', value: s.deviceName.trim() || NOT_CONFIGURED, notConfigured: !s.deviceName.trim() })
    rows.push({ key: 'device_role', label: 'Role', value: s.deviceRole || NOT_CONFIGURED, notConfigured: !s.deviceRole })
  }
  if (s.policyLabel) rows.push({ key: 'policy', label: s.policyRowLabel ?? 'AI processing', value: s.policyLabel })
  rows.push({ key: 'context', label: 'Your context', value: s.contextSummary })
  if (s.kind === 'mutual') {
    rows.push({ key: 'attach_privacy', label: 'Your privacy information', value: s.attachPrivacy ? 'Attached' : 'Not attached' })
  }
  return rows
}

export function AcceptorSideOverview({
  input,
  onEdit,
  colors,
  style,
}: {
  input: AcceptorSideInput
  onEdit: (target: AcceptorEditTarget) => void
  colors: AcceptColors
  style?: React.CSSProperties
}) {
  const rows = acceptorSideRows(input)
  return (
    <section aria-label="Your side" data-testid="acceptor-side-overview" style={style}>
      <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '6px', color: colors.text }}>Your side</div>
      <dl style={dlStyle}>
        {rows.map((r) => (
          <React.Fragment key={r.key}>
            <dt style={{ color: colors.muted, fontWeight: 600 }}>{r.label}</dt>
            <dd data-testid={`acceptor-side-row-${r.key}`} style={{ margin: 0, color: r.notConfigured ? colors.warn : colors.text, overflowWrap: 'anywhere' }}>
              {r.value}
              <PencilButton label={r.label} onClick={() => onEdit(r.key)} testId={`acceptor-side-edit-${r.key}`} />
            </dd>
          </React.Fragment>
        ))}
      </dl>
    </section>
  )
}

/** Scroll a control into view and focus it (pencil target). */
export function focusControl(el: HTMLElement | null): void {
  if (!el) return
  el.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  const inner = el.matches?.('input,select,textarea,button') ? el : (el.querySelector?.('input,select,textarea,button') as HTMLElement | null)
  ;(inner ?? el).focus?.()
}

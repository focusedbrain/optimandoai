/**
 * H2/H3 — a formed handshake's privacy information, read-only.
 *
 * Up to two sections, one per side that attached a block ("Privacy information from <party>";
 * a public offering's is "Privacy information from the sender"). Internal connections and
 * mutual agreements where neither side attached one show nothing: no section, no placeholder.
 *
 * The initiator sees a one-time notice when the acceptor attached a block. There is no
 * confirmation step: the notice is shown once per handshake on this device, then not again.
 */
import React, { useEffect, useState } from 'react'
import { privacyBlockDisplay, privacySectionTitle } from '@shared/handshake/connectOfferPreview'
import { OTHER_SIDE_ATTACHED_PRIVACY_NOTICE } from '@shared/handshake/privacySettings'
import { OfferPrivacySection, type AcceptColors } from './AcceptPrivacyParts'

export interface HandshakePrivacyBlocksView {
  offering_kind: 'internal' | 'public_offering' | 'mutual' | null
  initiator: Record<string, unknown> | null
  acceptor: Record<string, unknown> | null
}

export interface HandshakePrivacySectionsInput {
  handshakeId: string
  localRole: 'initiator' | 'acceptor'
  initiatorParty: string
  acceptorParty: string
  blocks: HandshakePrivacyBlocksView | null | undefined
}

export interface PrivacySectionSpec {
  side: 'initiator' | 'acceptor'
  title: string
  block: Record<string, unknown>
}

/** The sections to show (pure): none for internal, one per attached block otherwise. */
export function handshakePrivacySections(i: HandshakePrivacySectionsInput): PrivacySectionSpec[] {
  const b = i.blocks
  if (!b || b.offering_kind === 'internal') return []
  const publicOffering = b.offering_kind === 'public_offering'
  const out: PrivacySectionSpec[] = []
  if (b.initiator) out.push({ side: 'initiator', title: privacySectionTitle(publicOffering, i.initiatorParty), block: b.initiator })
  if (b.acceptor) out.push({ side: 'acceptor', title: privacySectionTitle(false, i.acceptorParty), block: b.acceptor })
  return out
}

const NOTICE_KEY_PREFIX = 'handshake-privacy-notice-seen:'

interface NoticeStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function defaultStorage(): NoticeStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/**
 * True the first time it is asked for this handshake on this device; records that it was shown.
 * Without storage the notice is shown (never lost silently).
 */
export function takeOtherSideAttachedNotice(handshakeId: string, storage: NoticeStorage | null = defaultStorage()): boolean {
  if (!storage) return true
  const key = NOTICE_KEY_PREFIX + handshakeId
  try {
    if (storage.getItem(key)) return false
    storage.setItem(key, new Date().toISOString())
  } catch {
    /* storage unavailable: show it */
  }
  return true
}

export function HandshakePrivacySections({
  input,
  colors,
  sectionStyle,
  storage,
}: {
  input: HandshakePrivacySectionsInput
  colors: AcceptColors
  sectionStyle?: React.CSSProperties
  storage?: NoticeStorage | null
}) {
  const sections = handshakePrivacySections(input)
  const acceptorAttached = sections.some((s) => s.side === 'acceptor')
  const [showNotice, setShowNotice] = useState(false)
  useEffect(() => {
    if (input.localRole === 'initiator' && acceptorAttached) {
      setShowNotice(takeOtherSideAttachedNotice(input.handshakeId, storage === undefined ? defaultStorage() : storage))
    } else {
      setShowNotice(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input.handshakeId, input.localRole, acceptorAttached])

  if (sections.length === 0) return null
  return (
    <div data-testid="handshake-privacy-sections">
      {showNotice && (
        <div
          role="status"
          data-testid="other-side-attached-privacy-notice"
          style={{ ...sectionStyle, fontSize: '12px', fontWeight: 600, color: colors.text }}
        >
          {OTHER_SIDE_ATTACHED_PRIVACY_NOTICE}
        </div>
      )}
      {sections.map((s) => {
        const info = privacyBlockDisplay(s.block, s.title)
        return info ? (
          <OfferPrivacySection
            key={s.side}
            info={info}
            colors={colors}
            style={sectionStyle}
            testId={`handshake-privacy-${s.side}`}
            note={
              s.side === input.localRole
                ? 'Read-only. Signed by you when this connection was formed.'
                : 'Read-only. Signed by the other side when this connection was formed.'
            }
          />
        ) : null
      })}
    </div>
  )
}

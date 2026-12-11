/**
 * Shown where a mail-account entry point would be while EXTERNAL_MAIL_PARKED is on
 * (packages/shared/src/externalMail/external-mail-switch.json). Used by the extension and,
 * through the @ext alias, by the desktop renderer.
 */

import React from 'react'
import { EXTERNAL_MAIL_PARKED_MESSAGE } from '@shared/externalMail/externalMailSwitch'

export { isExternalMailParked, EXTERNAL_MAIL_PARKED_MESSAGE } from '@shared/externalMail/externalMailSwitch'

export interface ExternalMailParkedNoticeProps {
  /** Light surfaces use dark text; dark surfaces use light text. */
  theme?: 'light' | 'dark'
  style?: React.CSSProperties
}

export function ExternalMailParkedNotice({ theme = 'light', style }: ExternalMailParkedNoticeProps): React.ReactElement {
  return (
    <div
      role="note"
      data-testid="external-mail-parked-notice"
      style={{
        padding: '8px 12px',
        fontSize: '12px',
        color: theme === 'light' ? '#64748b' : 'rgba(255,255,255,0.7)',
        ...style,
      }}
    >
      {EXTERNAL_MAIL_PARKED_MESSAGE}
    </div>
  )
}

/**
 * Item B — an internal handshake is reported as sent only when the relay accepted
 * it; every other relay_delivery value is an error that names the cause and the
 * next step. The delivery panel offers the relay send for internal handshakes even
 * while external mail is parked, and it needs no email account.
 */
import { describe, it, expect, afterEach } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { internalRelayDeliveryOutcome } from '../internalRelayDelivery'
import { SendHandshakeDelivery } from '../components/SendHandshakeDelivery'
import { setExternalMailParkedForTests, isExternalMailParked } from '@shared/externalMail/externalMailSwitch'

describe('internalRelayDeliveryOutcome', () => {
  it('pushed_live → sent, says the other device received it', () => {
    const o = internalRelayDeliveryOutcome({ relay_delivery: 'pushed_live' })
    expect(o.sent).toBe(true)
    expect(o.status).toBe('pushed_live')
    expect(o.sent && o.title).toBe('Delivered to your other device')
  })

  it('queued_recipient_offline → sent, says it is queued for the offline device', () => {
    const o = internalRelayDeliveryOutcome({ relay_delivery: 'queued_recipient_offline' })
    expect(o.sent).toBe(true)
    expect(o.status).toBe('queued')
    expect(o.message).toContain('offline')
  })

  it('coordination_unavailable → error with relay_error and the next step', () => {
    const o = internalRelayDeliveryOutcome({ relay_delivery: 'coordination_unavailable', relay_error: 'HTTP 400 no route' })
    expect(o.sent).toBe(false)
    expect(o.status).toBe('coordination_unavailable')
    expect(o.message).toContain('not delivered')
    expect(o.message).toContain('HTTP 400 no route')
    expect(o.message).toContain('signed in')
    expect(o.message).toContain('Email as attachment')
  })

  it('skipped → error with relay_error and the next step', () => {
    const o = internalRelayDeliveryOutcome({ relay_delivery: 'skipped', relay_error: 'the coordination relay is not configured on this device' })
    expect(o.sent).toBe(false)
    expect(o.status).toBe('skipped')
    expect(o.message).toContain('not configured')
    expect(o.message).toContain('send again')
  })

  it('missing or unknown value → error, never "sent"', () => {
    for (const v of [null, undefined, '', 'something_else']) {
      const o = internalRelayDeliveryOutcome({ relay_delivery: v })
      expect(o.sent).toBe(false)
      expect(o.status).toBe('unknown')
      expect(o.message).toContain('no delivery result')
    }
  })
})

describe('SendHandshakeDelivery — internal relay send option', () => {
  afterEach(() => setExternalMailParkedForTests(null))

  it('internal handshake while mail is parked: relay send offered, selected, no email account needed', () => {
    setExternalMailParkedForTests(true)
    expect(isExternalMailParked()).toBe(true)
    const html = renderToStaticMarkup(
      React.createElement(SendHandshakeDelivery, {
        isInternalHandshake: true,
        emailAccounts: [],
        deviceName: 'Host PC',
        deviceRole: 'host',
        localInstanceId: 'dev-1',
        localPairingCode: '111222',
        lockedRecipientEmail: 'me@example.com',
      }),
    )
    expect(html).toContain('Send to my device')
    expect(html).toContain('data-testid="internal-relay-send-button"')
    expect(html).not.toContain('Email via API')
    expect(html).not.toContain('No email account connected')
    // H: the send overview names the internal connection.
    expect(html).toContain('data-testid="send-overview-internal-note"')
    expect(html).toContain('no separate privacy agreement applies')
  })

  it('external handshake: no relay option', () => {
    setExternalMailParkedForTests(false)
    const html = renderToStaticMarkup(React.createElement(SendHandshakeDelivery, { emailAccounts: [] }))
    expect(html).not.toContain('Send to my device')
    expect(html).toContain('Email via API')
    expect(html).not.toContain('send-overview-internal-note')
  })
})

describe('SendHandshakeDelivery — item D: registration status under this device\'s code', () => {
  afterEach(() => setExternalMailParkedForTests(null))
  const render = (registration: unknown) =>
    renderToStaticMarkup(
      React.createElement(SendHandshakeDelivery, {
        isInternalHandshake: true,
        emailAccounts: [],
        deviceName: 'Host PC',
        deviceRole: 'host',
        localInstanceId: 'dev-1',
        localPairingCode: '111222',
        lockedRecipientEmail: 'me@example.com',
        ...(registration === 'omit' ? {} : { localPairingCodeRegistration: registration }),
      } as never),
    )

  it('registered: the code can be used now', () => {
    const html = render({ state: 'registered', code: '111222', updatedAt: 1 })
    expect(html).toContain('data-testid="internal-self-pairing-registration"')
    expect(html).toContain('data-usable="true"')
    expect(html).toContain('Registered. Your other device can use this code now.')
  })

  it('pending: says it cannot be used yet, with the reason', () => {
    const html = render({ state: 'pending', code: '111222', reason: 'not signed in yet', updatedAt: 1 })
    expect(html).toContain('data-usable="false"')
    expect(html).toContain('This code cannot be used yet: not signed in yet.')
  })

  it('failed: shows the reason as an alert', () => {
    const html = render({ state: 'failed', code: '111222', reason: 'every retry collided', updatedAt: 1 })
    expect(html).toContain('role="alert"')
    expect(html).toContain('every retry collided')
  })

  it('no status yet, or a status for an older code: not usable yet', () => {
    expect(render(null)).toContain('cannot be used on your other device yet')
    expect(render({ state: 'registered', code: '999000', updatedAt: 1 })).toContain('data-usable="false"')
  })

  it('a caller without a status source shows no status line', () => {
    expect(render('omit')).not.toContain('internal-self-pairing-registration')
  })
})

/**
 * What the user is told after an internal (same-account) handshake was sent over
 * the coordination relay. `handshake.initiate` returns `relay_delivery` and, on
 * failure, `relay_error`; the delivery panel shows "sent" only when the relay
 * accepted the request (pushed live, or queued for the offline device). Every
 * other value is shown as an error that names the cause and the next step.
 */

export type InternalRelayDelivery =
  | 'pushed_live'
  | 'queued_recipient_offline'
  | 'coordination_unavailable'
  | 'skipped'

export type InternalRelayOutcome =
  | { sent: true; status: 'pushed_live' | 'queued'; title: string; message: string }
  | { sent: false; status: 'coordination_unavailable' | 'skipped' | 'unknown'; message: string }

const NEXT_STEP =
  'Check that both devices are signed in to the same account and online, then send again. ' +
  'You can also choose "Email as attachment" to download the .beap file and open it on the other device.'

export function internalRelayDeliveryOutcome(result: {
  relay_delivery?: string | null
  relay_error?: string | null
}): InternalRelayOutcome {
  const cause = typeof result.relay_error === 'string' && result.relay_error.trim() ? result.relay_error.trim() : null
  switch (result.relay_delivery) {
    case 'pushed_live':
      return {
        sent: true,
        status: 'pushed_live',
        title: 'Delivered to your other device',
        message: 'Your other device received the handshake request. Open it there and accept it.',
      }
    case 'queued_recipient_offline':
      return {
        sent: true,
        status: 'queued',
        title: 'Queued for your other device',
        message:
          'Your other device is offline. The relay holds the handshake request and delivers it when that device comes online; accept it there.',
      }
    case 'coordination_unavailable':
      return {
        sent: false,
        status: 'coordination_unavailable',
        message:
          `The handshake request was not delivered to your other device: ${cause ?? 'the coordination relay did not accept it'}. ` +
          `It is saved on this device as waiting for acceptance. ${NEXT_STEP}`,
      }
    case 'skipped':
      return {
        sent: false,
        status: 'skipped',
        message:
          `The handshake request was not sent to your other device: ${cause ?? 'the coordination relay is not configured on this device'}. ` +
          `It is saved on this device as waiting for acceptance. ${NEXT_STEP}`,
      }
    default:
      return {
        sent: false,
        status: 'unknown',
        message:
          `The handshake request was saved on this device, but the relay reported no delivery result${cause ? ` (${cause})` : ''}, ` +
          `so it is unknown whether your other device received it. ${NEXT_STEP}`,
      }
  }
}

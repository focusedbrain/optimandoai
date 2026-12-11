/**
 * Delivery mode of the send-handshake form, derived from one source of truth.
 *
 * The mode follows the internal flag. An explicit choice by the user counts only for the kind of
 * handshake it was made for: when the form becomes internal (preset, or the "Internal handshake"
 * checkbox), any earlier choice is dropped and the mode is "Send to my device" (relay push via
 * handshake.initiate). Downloading the .beap file stays available as an explicit choice.
 */

export type DeliveryMode = 'api' | 'relay' | 'attachment'

/** The user's explicit choice and the kind of handshake it was made for. */
export interface DeliveryChoice {
  internal: boolean
  mode: DeliveryMode
}

export function resolveDeliveryMode(isInternal: boolean, choice: DeliveryChoice | null): DeliveryMode {
  const own = choice && choice.internal === isInternal ? choice.mode : null
  if (isInternal) return own === 'attachment' ? 'attachment' : 'relay'
  return own === 'api' || own === 'attachment' ? own : 'attachment'
}

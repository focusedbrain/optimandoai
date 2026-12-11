/**
 * Registration state of this device's 6-digit pairing code with the coordination
 * service, and how the UI shows it.
 *
 * The code is a routing token only (PC-1): the other device types it to address
 * this device. It works only once the coordination service has it on record for
 * this account; until then an internal handshake addressed to it cannot resolve.
 * The state is therefore shown next to the code, never only in a console line.
 */

export type PairingCodeRegistrationState = 'registered' | 'pending' | 'failed'

export interface PairingCodeRegistrationStatus {
  state: PairingCodeRegistrationState
  /** The code this status is about. A status for another code counts as pending. */
  code: string
  /** Why the code is not registered yet (pending / failed). */
  reason?: string
  /** Epoch ms of the last change. */
  updatedAt: number
}

export interface PairingCodeRegistrationView {
  /** The code can be typed on the other device now. */
  usable: boolean
  kind: 'success' | 'muted' | 'error'
  /** Short line shown next to the code. */
  text: string
}

export function isPairingCodeRegistrationStatus(x: unknown): x is PairingCodeRegistrationStatus {
  if (!x || typeof x !== 'object') return false
  const o = x as Record<string, unknown>
  return (
    (o.state === 'registered' || o.state === 'pending' || o.state === 'failed') &&
    typeof o.code === 'string' &&
    typeof o.updatedAt === 'number'
  )
}

export function pairingCodeRegistrationView(
  currentCode: string,
  status: PairingCodeRegistrationStatus | null | undefined,
): PairingCodeRegistrationView {
  if (!status || status.code !== currentCode) {
    return {
      usable: false,
      kind: 'muted',
      text: 'Registering this code with the coordination service. It cannot be used on your other device yet.',
    }
  }
  if (status.state === 'registered') {
    return { usable: true, kind: 'success', text: 'Registered. Your other device can use this code now.' }
  }
  const why = status.reason?.trim() ? status.reason.trim() : 'the coordination service has not confirmed it yet'
  if (status.state === 'pending') {
    return {
      usable: false,
      kind: 'muted',
      text: `This code cannot be used yet: ${why}. This device retries automatically.`,
    }
  }
  return {
    usable: false,
    kind: 'error',
    text: `This code cannot be used: ${why}.`,
  }
}

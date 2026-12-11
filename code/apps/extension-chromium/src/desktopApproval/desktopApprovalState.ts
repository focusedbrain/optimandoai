/**
 * Connection state between this extension and the Optirando desktop app, as the user must see it.
 *
 * A new extension must be approved in the desktop app before it receives the per-launch secret.
 * While that approval is pending, denied or expired, every call to the desktop app is answered at
 * once with that typed state (never a timeout, a login error or a generic connection error), and
 * every surface shows the state with its next step.
 *
 * Server side: apps/electron-vite-project/electron/main/localApi/wsPairing.ts sends
 * `ELECTRON_PAIRING_STATUS { state, expiresAt?, askAgainAfter? }` on the local WebSocket.
 */

export type DesktopApprovalState =
  | 'app_not_running'
  | 'approval_pending'
  | 'approval_denied'
  | 'approval_expired'
  | 'connected'

export interface DesktopApprovalSnapshot {
  state: DesktopApprovalState
  /** Epoch ms at which a pending approval expires. */
  expiresAt?: number
  /** Epoch ms before which "Ask again" is refused by the app. */
  askAgainAfter?: number
}

/** chrome.runtime messages between the background and extension pages. */
export const DESKTOP_APPROVAL_MSG = {
  /** Background -> pages: the state changed (payload: DesktopApprovalSnapshot). */
  STATE: 'DESKTOP_APPROVAL_STATE',
  /** Page -> background: current snapshot. */
  GET: 'DESKTOP_APPROVAL_GET',
  /** Page -> background: bring the confirmation window in the desktop app to the front. */
  FOCUS: 'DESKTOP_APPROVAL_FOCUS',
  /** Page -> background: ask the desktop app again after a denial or expiry. */
  ASK_AGAIN: 'DESKTOP_APPROVAL_ASK_AGAIN',
} as const

/** Local WebSocket messages to the desktop app (understood before approval). */
export const LOCAL_API_APPROVAL_FOCUS = 'LOCAL_API_APPROVAL_FOCUS'
export const LOCAL_API_APPROVAL_REQUEST = 'LOCAL_API_APPROVAL_REQUEST'

export interface DesktopApprovalCopy {
  /** What is going on. */
  text: string
  /** What the user can do next. */
  next?: string
  /** Button label, when there is a button. */
  action?: 'Show confirmation window' | 'Ask again'
}

export const DESKTOP_APPROVAL_COPY: Record<DesktopApprovalState, DesktopApprovalCopy> = {
  app_not_running: {
    text: 'The Optirando desktop app is not running.',
    next: 'Start the Optirando desktop app.',
  },
  approval_pending: {
    text: 'Waiting for your confirmation in the Optirando desktop app.',
    next: 'Choose Allow in the window "Optirando needs your confirmation".',
    action: 'Show confirmation window',
  },
  approval_denied: {
    text: 'This browser extension was denied access in the Optirando desktop app.',
    next: 'If that was a mistake, ask again and choose Allow.',
    action: 'Ask again',
  },
  approval_expired: {
    text: 'The confirmation request in the Optirando desktop app expired.',
    next: 'Ask again and choose Allow in the desktop app.',
    action: 'Ask again',
  },
  connected: {
    text: 'Connected to the Optirando desktop app.',
  },
}

/** States in which the desktop app refuses this extension until the user acts. */
export function isApprovalBlocking(state: DesktopApprovalState | undefined | null): boolean {
  return state === 'approval_pending' || state === 'approval_denied' || state === 'approval_expired'
}

/**
 * The immediate answer for any call to the desktop app while approval applies. Carries both
 * `ok` and `success` (both response shapes are in use) and the typed state.
 */
export function approvalBlockedResponse(snap: DesktopApprovalSnapshot): {
  ok: false
  success: false
  approvalState: DesktopApprovalState
  error: string
} {
  return { ok: false, success: false, approvalState: snap.state, error: DESKTOP_APPROVAL_COPY[snap.state].text }
}

/** A synthetic HTTP response for fetch-based callers (no network request is made). */
export function approvalBlockedHttpResponse(snap: DesktopApprovalSnapshot): Response {
  return new Response(JSON.stringify(approvalBlockedResponse(snap)), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** Parse `ELECTRON_PAIRING_STATUS` from the desktop app; null for anything else. */
export function parsePairingStatusMessage(data: unknown): DesktopApprovalSnapshot | null {
  if (!data || typeof data !== 'object') return null
  const d = data as { type?: unknown; state?: unknown; expiresAt?: unknown; askAgainAfter?: unknown }
  if (d.type !== 'ELECTRON_PAIRING_STATUS') return null
  const state = d.state
  if (state !== 'approval_pending' && state !== 'approval_denied' && state !== 'approval_expired' && state !== 'connected') {
    return null
  }
  return {
    state,
    ...(typeof d.expiresAt === 'number' ? { expiresAt: d.expiresAt } : {}),
    ...(typeof d.askAgainAfter === 'number' ? { askAgainAfter: d.askAgainAfter } : {}),
  }
}

/** Holds the current snapshot and tells listeners about real changes only. */
export class DesktopApprovalTracker {
  private snap: DesktopApprovalSnapshot
  private readonly listeners = new Set<(s: DesktopApprovalSnapshot) => void>()

  constructor(initial: DesktopApprovalSnapshot = { state: 'app_not_running' }) {
    this.snap = initial
  }

  get(): DesktopApprovalSnapshot {
    return this.snap
  }

  set(next: DesktopApprovalSnapshot): void {
    const prev = this.snap
    if (prev.state === next.state && prev.expiresAt === next.expiresAt && prev.askAgainAfter === next.askAgainAfter) return
    this.snap = next
    for (const l of this.listeners) {
      try {
        l(next)
      } catch {
        /* a listener error must not stop the others */
      }
    }
  }

  /**
   * The socket to the app closed. A denial or expiry stays visible (the user still has to act);
   * otherwise the app is treated as not running until the socket is back.
   */
  socketClosed(): void {
    if (this.snap.state === 'approval_denied' || this.snap.state === 'approval_expired') return
    this.set({ state: 'app_not_running' })
  }

  onChange(listener: (s: DesktopApprovalSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

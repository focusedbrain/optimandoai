/**
 * Shows the desktop-app approval state on an extension page, with the next step:
 *
 *   approval_pending  "Waiting for your confirmation in the Optirando desktop app."  [Show confirmation window]
 *   approval_denied   denied text                                                   [Ask again]
 *   approval_expired  expired text                                                  [Ask again]
 *   app_not_running   "Start the Optirando desktop app."   (only with showWhenNotRunning)
 *
 * Nothing is shown when connected. After approval the background receives the secret on the same
 * socket and broadcasts `connected`; the notice disappears and `useOnDesktopConnected` callbacks
 * run, so nothing has to be retried or reloaded.
 */

import React, { useEffect, useRef, useState } from 'react'
import {
  DESKTOP_APPROVAL_COPY,
  DESKTOP_APPROVAL_MSG,
  isApprovalBlocking,
  type DesktopApprovalSnapshot,
} from './desktopApprovalState'

function hasRuntime(): boolean {
  return typeof chrome !== 'undefined' && !!chrome.runtime?.sendMessage
}

/** Current approval snapshot, kept up to date from the background. */
export function useDesktopApprovalState(): DesktopApprovalSnapshot | null {
  const [snap, setSnap] = useState<DesktopApprovalSnapshot | null>(null)
  useEffect(() => {
    if (!hasRuntime()) return
    let alive = true
    try {
      chrome.runtime.sendMessage({ type: DESKTOP_APPROVAL_MSG.GET }, (r: DesktopApprovalSnapshot | undefined) => {
        void chrome.runtime.lastError
        if (alive && r && typeof r.state === 'string') setSnap(r)
      })
    } catch {
      /* background not reachable */
    }
    const listener = (msg: unknown) => {
      const m = msg as { type?: unknown } & DesktopApprovalSnapshot
      if (m?.type !== DESKTOP_APPROVAL_MSG.STATE || typeof m.state !== 'string') return
      setSnap({ state: m.state, expiresAt: m.expiresAt, askAgainAfter: m.askAgainAfter })
    }
    chrome.runtime.onMessage?.addListener(listener)
    return () => {
      alive = false
      chrome.runtime.onMessage?.removeListener(listener)
    }
  }, [])
  return snap
}

/** Runs `callback` once each time the state changes from pending / denied / expired to connected. */
export function useOnDesktopConnected(callback: () => void): void {
  const snap = useDesktopApprovalState()
  const prev = useRef<string | null>(null)
  const cb = useRef(callback)
  cb.current = callback
  useEffect(() => {
    const state = snap?.state ?? null
    if (state === 'connected' && prev.current && isApprovalBlocking(prev.current as never)) cb.current()
    prev.current = state
  }, [snap?.state])
}

function formatRemaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function DesktopApprovalNoticeView(props: {
  snap: DesktopApprovalSnapshot | null
  now: number
  showWhenNotRunning?: boolean
  busy?: boolean
  onFocus: () => void
  onAskAgain: () => void
}): React.ReactElement | null {
  const { snap, now } = props
  if (!snap) return null
  if (snap.state === 'connected') return null
  if (snap.state === 'app_not_running' && !props.showWhenNotRunning) return null
  const copy = DESKTOP_APPROVAL_COPY[snap.state]
  const askBlockedFor = snap.state === 'approval_denied' && snap.askAgainAfter ? snap.askAgainAfter - now : 0
  const tone = snap.state === 'approval_pending' ? '#b45309' : snap.state === 'app_not_running' ? '#475569' : '#b91c1c'
  return (
    <div
      role={snap.state === 'approval_pending' ? 'status' : 'alert'}
      data-testid="desktop-approval-notice"
      data-state={snap.state}
      style={{
        position: 'sticky',
        top: 0,
        zIndex: 2147483000,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 8,
        padding: '8px 12px',
        background: '#fffbeb',
        borderBottom: `2px solid ${tone}`,
        color: '#0f172a',
        fontSize: 12,
        lineHeight: 1.4,
        fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
      }}
    >
      <div style={{ flex: '1 1 200px' }}>
        <div style={{ fontWeight: 600, color: tone }}>{copy.text}</div>
        {copy.next ? <div style={{ color: '#334155' }}>{copy.next}</div> : null}
        {snap.state === 'approval_pending' && snap.expiresAt ? (
          <div style={{ color: '#64748b' }} data-testid="desktop-approval-expires">
            The request expires in {formatRemaining(snap.expiresAt - now)}.
          </div>
        ) : null}
      </div>
      {copy.action ? (
        <button
          type="button"
          disabled={props.busy || askBlockedFor > 0}
          onClick={snap.state === 'approval_pending' ? props.onFocus : props.onAskAgain}
          title={askBlockedFor > 0 ? `Available in ${Math.ceil(askBlockedFor / 1000)} s` : undefined}
          style={{
            padding: '5px 12px',
            fontSize: 12,
            fontWeight: 600,
            borderRadius: 6,
            border: 'none',
            cursor: props.busy || askBlockedFor > 0 ? 'default' : 'pointer',
            background: '#4f46e5',
            color: '#fff',
            opacity: props.busy || askBlockedFor > 0 ? 0.6 : 1,
          }}
        >
          {copy.action}
        </button>
      ) : null}
    </div>
  )
}

export function DesktopApprovalNotice(props: { showWhenNotRunning?: boolean }): React.ReactElement | null {
  const snap = useDesktopApprovalState()
  const [now, setNow] = useState(() => Date.now())
  const [busy, setBusy] = useState(false)
  const ticking = snap?.state === 'approval_pending' || snap?.state === 'approval_denied'
  useEffect(() => {
    if (!ticking) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [ticking])
  const send = (type: string) => {
    if (!hasRuntime()) return
    setBusy(true)
    try {
      chrome.runtime.sendMessage({ type }, () => {
        void chrome.runtime.lastError
        setBusy(false)
      })
    } catch {
      setBusy(false)
    }
  }
  return (
    <DesktopApprovalNoticeView
      snap={snap}
      now={now}
      busy={busy}
      showWhenNotRunning={props.showWhenNotRunning}
      onFocus={() => send(DESKTOP_APPROVAL_MSG.FOCUS)}
      onAskAgain={() => send(DESKTOP_APPROVAL_MSG.ASK_AGAIN)}
    />
  )
}

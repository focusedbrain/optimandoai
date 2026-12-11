import fs from 'fs'
import path from 'path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createLaunchSecretFetch } from '../../rpc/launchSecretFetch'
import { DesktopApprovalNoticeView } from '../DesktopApprovalNotice'
import {
  DESKTOP_APPROVAL_COPY,
  DesktopApprovalTracker,
  approvalBlockedHttpResponse,
  approvalBlockedResponse,
  isApprovalBlocking,
  parsePairingStatusMessage,
  type DesktopApprovalSnapshot,
  type DesktopApprovalState,
} from '../desktopApprovalState'

/** Phrases that would mask an approval as some other failure. */
const MASKING = /sign.?in failed|login failed|signature|handshake (failed|error)|not connected|unauthori[sz]ed|timeout|try again in a few seconds/i

describe('typed approval states', () => {
  it('uses exactly the five states, with the required texts and next steps', () => {
    expect(Object.keys(DESKTOP_APPROVAL_COPY).sort()).toEqual(
      ['app_not_running', 'approval_denied', 'approval_expired', 'approval_pending', 'connected'].sort(),
    )
    expect(DESKTOP_APPROVAL_COPY.approval_pending.text).toBe('Waiting for your confirmation in the Optirando desktop app.')
    expect(DESKTOP_APPROVAL_COPY.approval_pending.action).toBe('Show confirmation window')
    expect(DESKTOP_APPROVAL_COPY.app_not_running.next).toBe('Start the Optirando desktop app.')
    expect(DESKTOP_APPROVAL_COPY.approval_denied.action).toBe('Ask again')
    expect(DESKTOP_APPROVAL_COPY.approval_expired.action).toBe('Ask again')
  })

  it('only pending, denied and expired block calls', () => {
    const blocking = (['app_not_running', 'approval_pending', 'approval_denied', 'approval_expired', 'connected'] as const).filter(
      (s) => isApprovalBlocking(s),
    )
    expect(blocking).toEqual(['approval_pending', 'approval_denied', 'approval_expired'])
  })

  it('parses the desktop app status message and ignores anything else', () => {
    expect(parsePairingStatusMessage({ type: 'ELECTRON_PAIRING_STATUS', state: 'approval_pending', expiresAt: 5 })).toEqual({
      state: 'approval_pending',
      expiresAt: 5,
    })
    expect(parsePairingStatusMessage({ type: 'ELECTRON_PAIRING_STATUS', state: 'something_else' })).toBeNull()
    expect(parsePairingStatusMessage({ type: 'pong' })).toBeNull()
    expect(parsePairingStatusMessage(null)).toBeNull()
  })

  it('tracker: notifies on real changes; a closed socket keeps denied / expired visible', () => {
    const t = new DesktopApprovalTracker()
    const seen: DesktopApprovalState[] = []
    t.onChange((s) => seen.push(s.state))
    t.set({ state: 'approval_pending', expiresAt: 1 })
    t.set({ state: 'approval_pending', expiresAt: 1 })
    t.set({ state: 'connected' })
    t.socketClosed()
    t.set({ state: 'approval_denied' })
    t.socketClosed()
    expect(seen).toEqual(['approval_pending', 'connected', 'app_not_running', 'approval_denied'])
    expect(t.get().state).toBe('approval_denied')
  })
})

describe('no call ends in a generic error while approval applies', () => {
  for (const state of ['approval_pending', 'approval_denied', 'approval_expired'] as const) {
    it(`${state}: the typed answer carries the state and its own text`, () => {
      const r = approvalBlockedResponse({ state })
      expect(r).toEqual({ ok: false, success: false, approvalState: state, error: DESKTOP_APPROVAL_COPY[state].text })
      expect(r.error).not.toMatch(MASKING)
    })
  }

  it('fetch to the desktop app answers immediately with the typed state and makes no request', async () => {
    const fetchImpl = vi.fn()
    const snap: DesktopApprovalSnapshot = { state: 'approval_pending', expiresAt: Date.now() + 60_000 }
    const electronFetch = createLaunchSecretFetch({
      getSecret: () => null,
      awaitFreshSecret: async () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      blocked: () => approvalBlockedHttpResponse(snap),
    })
    const res = await electronFetch('http://127.0.0.1:51248/api/handshake/list')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.approvalState).toBe('approval_pending')
    expect(body.error).toBe('Waiting for your confirmation in the Optirando desktop app.')
  })

  it('fetch goes ahead normally once connected', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }))
    const electronFetch = createLaunchSecretFetch({
      getSecret: () => 'secret',
      awaitFreshSecret: async () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      blocked: () => null,
    })
    expect((await electronFetch('http://127.0.0.1:51248/api/x')).status).toBe(200)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('background: sign-in, typed RPC, handshake/vault RPC and the key sync check the approval first', () => {
    const bg = fs.readFileSync(path.resolve(__dirname, '../../background.ts'), 'utf8')
    const block = (start: string, len = 1600) => bg.slice(bg.indexOf(start), bg.indexOf(start) + len)
    expect(block("if (msg && msg.type === 'ELECTRON_RPC')")).toContain('desktopApprovalBlock()')
    expect(block("if (msg && msg.type === 'AUTH_LOGIN')")).toContain('desktopApprovalBlock()')
    const vault = block("if (msg && msg.type === 'VAULT_RPC')", 600)
    expect(vault.indexOf('desktopApprovalBlock()')).toBeGreaterThan(0)
    expect(vault.indexOf('desktopApprovalBlock()')).toBeLessThan(vault.indexOf("'Not connected to Electron app'"))
    expect(block('async function ensureLaunchSecret(', 1200)).toContain('isApprovalBlocking(desktopApproval.get().state)')
    expect(block('const electronFetch = createLaunchSecretFetch({', 400)).toContain('blocked:')
  })
})

describe('notice', () => {
  const render = (snap: DesktopApprovalSnapshot | null, extra: Partial<{ showWhenNotRunning: boolean; now: number }> = {}) =>
    renderToStaticMarkup(
      <DesktopApprovalNoticeView snap={snap} now={extra.now ?? 0} showWhenNotRunning={extra.showWhenNotRunning} onFocus={() => {}} onAskAgain={() => {}} />,
    )

  it('pending: waiting text, button to show the confirmation window, and the time left', () => {
    const html = render({ state: 'approval_pending', expiresAt: 90_000 }, { now: 0 })
    expect(html).toContain('Waiting for your confirmation in the Optirando desktop app.')
    expect(html).toContain('Show confirmation window')
    expect(html).toContain('expires in 1:30')
  })

  it('denied and expired: own text and "Ask again"; denied button waits out the cooldown', () => {
    const denied = render({ state: 'approval_denied', askAgainAfter: 5_000 }, { now: 0 })
    expect(denied).toContain(DESKTOP_APPROVAL_COPY.approval_denied.text)
    expect(denied).toContain('Ask again')
    expect(denied).toMatch(/<button[^>]*disabled/)
    const expired = render({ state: 'approval_expired' })
    expect(expired).toContain(DESKTOP_APPROVAL_COPY.approval_expired.text)
    expect(expired).toContain('Ask again')
    expect(expired).not.toMatch(/<button[^>]*disabled/)
  })

  it('app not running: shown only where asked for, with "Start the Optirando desktop app."', () => {
    expect(render({ state: 'app_not_running' })).toBe('')
    expect(render({ state: 'app_not_running' }, { showWhenNotRunning: true })).toContain('Start the Optirando desktop app.')
  })

  it('connected or unknown: nothing', () => {
    expect(render({ state: 'connected' })).toBe('')
    expect(render(null)).toBe('')
  })

  it('is mounted on the side panel and the popup chat', () => {
    for (const f of ['../../sidepanel.tsx', '../../popup-chat.tsx']) {
      const src = fs.readFileSync(path.resolve(__dirname, f), 'utf8')
      expect(src).toContain('<DesktopApprovalNotice />')
      expect(src).toContain('useOnDesktopConnected(')
    }
  })
})

describe('encoding of background.ts (R9)', () => {
  const bg = fs.readFileSync(path.resolve(__dirname, '../../background.ts'), 'utf8')

  it('contains no double-encoded UTF-8 (e.g. "â€“" for "–")', () => {
    // UTF-8 bytes of –, —, →, ✅, ═ … read as Windows-1252 start with these sequences.
    expect(bg).not.toMatch(/â€|â†|âœ|â”|â•|ðŸ|Ã[\u0080-¿]/)
  })

  it('the connecting message renders its dash correctly', () => {
    expect(bg).toContain("'Connecting to desktop app – please try again in a few seconds.'")
  })
})

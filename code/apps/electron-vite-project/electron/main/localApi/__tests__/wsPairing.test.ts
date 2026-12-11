import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  ASK_AGAIN_COOLDOWN_MS,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  LocalApiPairing,
  handleUnapprovedMessage,
  parseApprovalTimeoutMs,
  type ApprovalPrompter,
  type LocalApiApprovalStatus,
  createFilePairingStore,
  createLocalApiVerifyClient,
  isBrowserExtensionOrigin,
  isLoopbackHostHeader,
  parseConfiguredOrigins,
  type PairingStore,
} from '../wsPairing'

const EXT_A = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
const EXT_B = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba'

function memoryStore(initial: string[] = []): PairingStore & { saved: string[][] } {
  let current = [...initial]
  const saved: string[][] = []
  return {
    saved,
    load: () => [...current],
    save: (o) => {
      current = [...o]
      saved.push([...o])
    },
  }
}

/** Prompter whose answer the test controls; counts how often a window was opened / focused. */
function fakePrompter(answer?: 'allow' | 'deny' | (() => Promise<'allow' | 'deny'>)) {
  const pending = new Map<string, (r: 'allow' | 'deny') => void>()
  const p = {
    opened: 0,
    focused: 0,
    closed: 0,
    open: vi.fn((origin: string, opts: { expiresAt: number; onShown: () => void }) => {
      p.opened++
      opts.onShown()
      if (typeof answer === 'function') return answer()
      if (answer) return Promise.resolve(answer)
      return new Promise<'allow' | 'deny'>((r) => pending.set(origin, r))
    }),
    focus: vi.fn((origin: string) => {
      p.focused++
      return pending.has(origin)
    }),
    close: vi.fn((origin: string) => {
      p.closed++
      pending.get(origin)?.('deny')
      pending.delete(origin)
    }),
    answer(origin: string, r: 'allow' | 'deny') {
      pending.get(origin)?.(r)
      pending.delete(origin)
    },
  }
  return p as typeof p & ApprovalPrompter
}

describe('origin rules', () => {
  it('recognises Chromium extension origins only', () => {
    expect(isBrowserExtensionOrigin(EXT_A)).toBe(true)
    expect(isBrowserExtensionOrigin('chrome-extension://short')).toBe(false)
    expect(isBrowserExtensionOrigin('https://evil.example')).toBe(false)
    expect(isBrowserExtensionOrigin('null')).toBe(false)
  })

  it('accepts only loopback Host headers for the port', () => {
    expect(isLoopbackHostHeader('127.0.0.1:51247', 51247)).toBe(true)
    expect(isLoopbackHostHeader('localhost:51247', 51247)).toBe(true)
    expect(isLoopbackHostHeader('evil.example:51247', 51247)).toBe(false)
    expect(isLoopbackHostHeader('127.0.0.1:80', 51247)).toBe(false)
    expect(isLoopbackHostHeader(undefined, 51247)).toBe(false)
  })

  it('parses the configured allowlist', () => {
    expect(parseConfiguredOrigins(` ${EXT_A}/ , ,HTTPS://Example.org `)).toEqual([EXT_A, 'https://example.org'])
  })
})

describe('LocalApiPairing', () => {
  it('rejects web origins and missing origins outright', () => {
    const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [], prompter: fakePrompter() })
    for (const o of ['https://evil.example', 'http://localhost:3000', 'null', '', undefined]) {
      expect(p.classify(o)).toBe('rejected')
    }
  })

  it('allows configured and paired origins, asks for unknown extension origins', () => {
    const p = new LocalApiPairing({ store: memoryStore([EXT_B]), configuredOrigins: [EXT_A], prompter: fakePrompter() })
    expect(p.classify(EXT_A)).toBe('allowed')
    expect(p.classify(EXT_B)).toBe('allowed')
    expect(p.classify('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe('needs_pairing')
  })

  it('approval is persisted and shared by concurrent requests (one prompt)', async () => {
    const store = memoryStore()
    const prompter = fakePrompter('allow')
    const p = new LocalApiPairing({ store, configuredOrigins: [], prompter })
    const [a, b] = await Promise.all([p.requestPairing(EXT_A), p.requestPairing(EXT_A)])
    expect(a && b).toBe(true)
    expect(prompter.opened).toBe(1)
    expect(store.saved.at(-1)).toEqual([EXT_A])
    expect(p.isAllowed(EXT_A)).toBe(true)
    // A new instance (app restart) still knows the pairing.
    expect(new LocalApiPairing({ store, configuredOrigins: [], prompter: fakePrompter() }).isAllowed(EXT_A)).toBe(true)
  })

  it('denial is remembered until restart, never persisted, and never re-prompts by itself', async () => {
    const store = memoryStore()
    const prompter = fakePrompter('deny')
    const p = new LocalApiPairing({ store, configuredOrigins: [], prompter })
    expect(await p.requestPairing(EXT_A)).toBe(false)
    // Still not allowed; it may connect only to learn its typed status.
    expect(p.isAllowed(EXT_A)).toBe(false)
    expect(p.classify(EXT_A)).toBe('needs_pairing')
    expect(p.status(EXT_A)?.state).toBe('approval_denied')
    expect(await p.requestPairing(EXT_A)).toBe(false)
    expect(prompter.opened).toBe(1)
    expect(store.saved).toEqual([])
  })

  it('a failing prompt counts as a denial', async () => {
    const p = new LocalApiPairing({
      store: memoryStore(),
      configuredOrigins: [],
      prompter: fakePrompter(async () => {
        throw new Error('no window')
      }),
    })
    expect(await p.requestPairing(EXT_A)).toBe(false)
  })

  it('web origins never reach the prompt', async () => {
    const prompter = fakePrompter('allow')
    const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [], prompter })
    expect(await p.requestPairing('https://evil.example')).toBe(false)
    expect(await p.askAgain('https://evil.example')).toBe(false)
    expect(prompter.open).not.toHaveBeenCalled()
  })

  it('file store ignores non-extension entries and survives a corrupt file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrdesk-pair-'))
    try {
      const file = path.join(dir, 'local-api-pairing.json')
      fs.writeFileSync(file, JSON.stringify({ pairedOrigins: [EXT_A, 'https://evil.example'] }))
      expect(createFilePairingStore(file).load()).toEqual([EXT_A])
      fs.writeFileSync(file, '{ broken')
      expect(createFilePairingStore(file).load()).toEqual([])
      createFilePairingStore(file).save([EXT_B])
      expect(createFilePairingStore(file).load()).toEqual([EXT_B])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('verifyClient on a real WebSocket server', () => {
  let wss: WebSocketServer
  let port: number
  let pairing: LocalApiPairing

  beforeEach(async () => {
    pairing = new LocalApiPairing({ store: memoryStore([EXT_B]), configuredOrigins: [], prompter: fakePrompter('deny') })
    // Port 0 → the OS picks a free port; the verifier is created once the port is known.
    let verify: ReturnType<typeof createLocalApiVerifyClient> | null = null
    wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      verifyClient: (info, cb) => verify!(info as never, cb),
    })
    await new Promise<void>((r) => wss.once('listening', () => r()))
    port = (wss.address() as { port: number }).port
    verify = createLocalApiVerifyClient(pairing, port, () => {})
  })

  afterEach(async () => {
    await new Promise<void>((r) => wss.close(() => r()))
  })

  function tryConnect(headers: Record<string, string>): Promise<'open' | number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { headers })
      ws.on('open', () => {
        ws.close()
        resolve('open')
      })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? -1))
      ws.on('error', () => {})
    })
  }

  it('rejects a web page origin with 403', async () => {
    expect(await tryConnect({ Origin: 'https://evil.example' })).toBe(403)
  })

  it('rejects a connection without Origin with 403', async () => {
    expect(await tryConnect({})).toBe(403)
  })

  it('rejects a non-loopback Host header with 403', async () => {
    expect(await tryConnect({ Origin: EXT_B, Host: `evil.example:${port}` })).toBe(403)
  })

  it('accepts a paired extension origin', async () => {
    expect(await tryConnect({ Origin: EXT_B })).toBe('open')
  })

  it('lets an unknown extension origin connect (pairing pending); after denial it still connects but is not allowed', async () => {
    expect(await tryConnect({ Origin: EXT_A })).toBe('open')
    expect(await pairing.requestPairing(EXT_A)).toBe(false)
    // The socket is accepted so the extension can receive `approval_denied` and offer "Ask again";
    // it never receives the secret (isAllowed stays false).
    expect(await tryConnect({ Origin: EXT_A })).toBe('open')
    expect(pairing.isAllowed(EXT_A)).toBe(false)
    expect(pairing.status(EXT_A)?.state).toBe('approval_denied')
  })
})

describe('approval state machine', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function setup(answer?: 'allow' | 'deny', timeoutMs = 120_000) {
    const store = memoryStore()
    const prompter = fakePrompter(answer)
    const statuses: LocalApiApprovalStatus[] = []
    const logs: string[] = []
    const p = new LocalApiPairing({
      store,
      configuredOrigins: [],
      prompter,
      timeoutMs,
      onStatus: (s) => statuses.push(s),
      log: (m) => logs.push(m),
    })
    const events = () =>
      logs
        .filter((l) => l.startsWith('[LOCAL_API_APPROVAL] '))
        .map((l) => JSON.parse(l.slice('[LOCAL_API_APPROVAL] '.length)).event as string)
    return { store, prompter, statuses, logs, events, p }
  }

  it('pending -> approved: persisted, status connected, one log line per transition', async () => {
    const { p, prompter, statuses, events, store } = setup()
    const result = p.requestPairing(EXT_A)
    expect(p.status(EXT_A)?.state).toBe('approval_pending')
    expect(p.status(EXT_A)?.expiresAt).toBeGreaterThan(Date.now())
    prompter.answer(EXT_A, 'allow')
    expect(await result).toBe(true)
    expect(p.status(EXT_A)?.state).toBe('connected')
    expect(statuses.map((s) => s.state)).toEqual(['approval_pending', 'connected'])
    expect(events()).toEqual(['requested', 'shown', 'approved'])
    expect(store.saved.at(-1)).toEqual([EXT_A])
  })

  it('pending -> denied', async () => {
    const { p, prompter, statuses, events } = setup()
    const result = p.requestPairing(EXT_A)
    prompter.answer(EXT_A, 'deny')
    expect(await result).toBe(false)
    expect(p.status(EXT_A)?.state).toBe('approval_denied')
    expect(statuses.map((s) => s.state)).toEqual(['approval_pending', 'approval_denied'])
    expect(events()).toEqual(['requested', 'shown', 'denied'])
  })

  it('pending -> expired after the timeout: window closed, typed status, no endless wait', async () => {
    vi.useFakeTimers()
    const { p, prompter, statuses, events } = setup(undefined, 30_000)
    const result = p.requestPairing(EXT_A)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(p.status(EXT_A)?.state).toBe('approval_pending')
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe(false)
    expect(prompter.closed).toBe(1)
    expect(p.status(EXT_A)?.state).toBe('approval_expired')
    expect(p.isAllowed(EXT_A)).toBe(false)
    expect(statuses.map((s) => s.state)).toEqual(['approval_pending', 'approval_expired'])
    expect(events()).toEqual(['requested', 'shown', 'expired'])
    // A late "Allow" from the closed window changes nothing.
    prompter.answer(EXT_A, 'allow')
    await Promise.resolve()
    expect(p.isAllowed(EXT_A)).toBe(false)
  })

  it('a second request while pending focuses the open window and never opens a second one', async () => {
    const { p, prompter, events } = setup()
    const first = p.requestPairing(EXT_A)
    const second = p.requestPairing(EXT_A)
    const third = p.askAgain(EXT_A)
    expect(prompter.opened).toBe(1)
    expect(prompter.focused).toBe(2)
    expect(events()).toEqual(['requested', 'shown', 'focused', 'focused'])
    prompter.answer(EXT_A, 'allow')
    expect(await Promise.all([first, second, third])).toEqual([true, true, true])
  })

  it('an approved extension is not asked again after an app restart (file store)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrdesk-pair-'))
    try {
      const file = path.join(dir, 'local-api-pairing.json')
      const first = fakePrompter('allow')
      const before = new LocalApiPairing({ store: createFilePairingStore(file), configuredOrigins: [], prompter: first })
      expect(await before.requestPairing(EXT_A)).toBe(true)
      // "Restart": a new instance on the same file.
      const second = fakePrompter('deny')
      const after = new LocalApiPairing({ store: createFilePairingStore(file), configuredOrigins: [], prompter: second })
      expect(after.isAllowed(EXT_A)).toBe(true)
      expect(await after.requestPairing(EXT_A)).toBe(true)
      expect(second.open).not.toHaveBeenCalled()
      // An unknown extension still needs approval.
      expect(after.isAllowed(EXT_B)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ask again: refused during the cooldown after a denial, then prompts again', async () => {
    vi.useFakeTimers()
    const { p, prompter, events } = setup('deny')
    expect(await p.requestPairing(EXT_A)).toBe(false)
    expect(await p.askAgain(EXT_A)).toBe(false)
    expect(prompter.opened).toBe(1)
    expect(events()).toContain('ask_again_refused')
    await vi.advanceTimersByTimeAsync(ASK_AGAIN_COOLDOWN_MS)
    expect(await p.askAgain(EXT_A)).toBe(false)
    expect(prompter.opened).toBe(2)
  })

  it('ask again after expiry opens a new prompt; approval then connects', async () => {
    vi.useFakeTimers()
    const { p, prompter } = setup(undefined, 10_000)
    void p.requestPairing(EXT_A)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(p.status(EXT_A)?.state).toBe('approval_expired')
    const again = p.askAgain(EXT_A)
    expect(p.status(EXT_A)?.state).toBe('approval_pending')
    prompter.answer(EXT_A, 'allow')
    expect(await again).toBe(true)
    expect(p.status(EXT_A)?.state).toBe('connected')
  })

  it('revoke removes a stored approval; the next connection is asked again', async () => {
    const { p, prompter, store, events } = setup('allow')
    expect(await p.requestPairing(EXT_A)).toBe(true)
    expect(p.revoke(EXT_A)).toBe(true)
    expect(p.isAllowed(EXT_A)).toBe(false)
    expect(store.saved.at(-1)).toEqual([])
    expect(events()).toContain('revoked')
    expect(await p.requestPairing(EXT_A)).toBe(true)
    expect(prompter.opened).toBe(2)
  })

  it('configured origins are allowed and cannot be revoked here', () => {
    const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [EXT_A], prompter: fakePrompter() })
    expect(p.revoke(EXT_A)).toBe(false)
    expect(p.isAllowed(EXT_A)).toBe(true)
  })

  it('timeout comes from the environment value, clamped, default 2 minutes', () => {
    expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(120_000)
    expect(parseApprovalTimeoutMs(undefined)).toBe(120_000)
    expect(parseApprovalTimeoutMs('abc')).toBe(120_000)
    expect(parseApprovalTimeoutMs('45000')).toBe(45_000)
    expect(parseApprovalTimeoutMs('5')).toBe(10_000)
    expect(parseApprovalTimeoutMs(String(10 * 60 * 60_000))).toBe(30 * 60_000)
  })
})

describe('local RPC while approval applies (handleUnapprovedMessage)', () => {
  function parse(replies: string[]) {
    return replies.map((r) => JSON.parse(r))
  }

  it('a request with an id gets an immediate typed approval_pending answer, never a generic error', () => {
    const prompter = fakePrompter()
    const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [], prompter })
    void p.requestPairing(EXT_A)
    const out = parse(handleUnapprovedMessage(p, EXT_A, JSON.stringify({ id: 'rpc-1', method: 'handshake.list' })))
    expect(out[0]).toMatchObject({ type: 'ELECTRON_PAIRING_STATUS', state: 'approval_pending' })
    expect(out[1]).toEqual({
      id: 'rpc-1',
      success: false,
      approvalState: 'approval_pending',
      error: 'Waiting for your confirmation in the Optirando desktop app.',
    })
    // Nothing that looks like a sign-in / handshake / connection failure.
    expect(JSON.stringify(out)).not.toMatch(/login|sign.?in|signature|handshake failed|not connected|unauthori/i)
  })

  it('pings get the status; denied and expired answers are typed too', async () => {
    const prompter = fakePrompter('deny')
    const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [], prompter })
    await p.requestPairing(EXT_A)
    const out = parse(handleUnapprovedMessage(p, EXT_A, JSON.stringify({ type: 'ping', id: 7 })))
    expect(out.map((o) => o.state ?? o.approvalState)).toEqual(['approval_denied', 'approval_denied'])
  })

  it('LOCAL_API_APPROVAL_FOCUS re-focuses the open window; LOCAL_API_APPROVAL_REQUEST asks again', async () => {
    vi.useFakeTimers()
    try {
      const prompter = fakePrompter()
      const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [], prompter, timeoutMs: 10_000 })
      void p.requestPairing(EXT_A)
      handleUnapprovedMessage(p, EXT_A, JSON.stringify({ type: 'LOCAL_API_APPROVAL_FOCUS' }))
      expect(prompter.focused).toBe(1)
      expect(prompter.opened).toBe(1)
      await vi.advanceTimersByTimeAsync(10_000)
      const out = parse(handleUnapprovedMessage(p, EXT_A, JSON.stringify({ type: 'LOCAL_API_APPROVAL_REQUEST' })))
      expect(prompter.opened).toBe(2)
      expect(out[0].state).toBe('approval_pending')
    } finally {
      vi.useRealTimers()
    }
  })

  it('garbage input changes nothing and gets only the status', () => {
    const prompter = fakePrompter()
    const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [], prompter })
    void p.requestPairing(EXT_A)
    expect(parse(handleUnapprovedMessage(p, EXT_A, '{broken'))).toHaveLength(1)
    expect(p.isAllowed(EXT_A)).toBe(false)
  })
})

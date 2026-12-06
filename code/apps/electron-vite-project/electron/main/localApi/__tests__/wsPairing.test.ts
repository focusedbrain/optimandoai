import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  LocalApiPairing,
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
    const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [], prompt: vi.fn() })
    for (const o of ['https://evil.example', 'http://localhost:3000', 'null', '', undefined]) {
      expect(p.classify(o)).toBe('rejected')
    }
  })

  it('allows configured and paired origins, asks for unknown extension origins', () => {
    const p = new LocalApiPairing({ store: memoryStore([EXT_B]), configuredOrigins: [EXT_A], prompt: vi.fn() })
    expect(p.classify(EXT_A)).toBe('allowed')
    expect(p.classify(EXT_B)).toBe('allowed')
    expect(p.classify('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe('needs_pairing')
  })

  it('approval is persisted and shared by concurrent requests (one prompt)', async () => {
    const store = memoryStore()
    const prompt = vi.fn(async () => true)
    const p = new LocalApiPairing({ store, configuredOrigins: [], prompt })
    const [a, b] = await Promise.all([p.requestPairing(EXT_A), p.requestPairing(EXT_A)])
    expect(a && b).toBe(true)
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(store.saved.at(-1)).toEqual([EXT_A])
    expect(p.isAllowed(EXT_A)).toBe(true)
    // A new instance (app restart) still knows the pairing.
    expect(new LocalApiPairing({ store, configuredOrigins: [], prompt: vi.fn() }).isAllowed(EXT_A)).toBe(true)
  })

  it('denial is remembered until restart and never persisted', async () => {
    const store = memoryStore()
    const prompt = vi.fn(async () => false)
    const p = new LocalApiPairing({ store, configuredOrigins: [], prompt })
    expect(await p.requestPairing(EXT_A)).toBe(false)
    expect(p.classify(EXT_A)).toBe('rejected')
    expect(await p.requestPairing(EXT_A)).toBe(false)
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(store.saved).toEqual([])
  })

  it('a failing prompt counts as a denial', async () => {
    const p = new LocalApiPairing({
      store: memoryStore(),
      configuredOrigins: [],
      prompt: async () => {
        throw new Error('no window')
      },
    })
    expect(await p.requestPairing(EXT_A)).toBe(false)
  })

  it('web origins never reach the prompt', async () => {
    const prompt = vi.fn(async () => true)
    const p = new LocalApiPairing({ store: memoryStore(), configuredOrigins: [], prompt })
    expect(await p.requestPairing('https://evil.example')).toBe(false)
    expect(prompt).not.toHaveBeenCalled()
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
    pairing = new LocalApiPairing({ store: memoryStore([EXT_B]), configuredOrigins: [], prompt: async () => false })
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

  it('lets an unknown extension origin connect (pairing pending), then rejects it after denial', async () => {
    expect(await tryConnect({ Origin: EXT_A })).toBe('open')
    expect(await pairing.requestPairing(EXT_A)).toBe(false)
    expect(await tryConnect({ Origin: EXT_A })).toBe(403)
  })
})

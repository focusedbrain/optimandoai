/**
 * Guard (author decision 2026-12-11): no code path sends an inference request over plain HTTP to a
 * non-loopback address. Host AI between devices goes through the sealed path only; the former direct
 * LAN path (`ollama_direct`, `http://<host-LAN-IP>:8080`) is permanently off.
 *
 * Each block fails if the matching layer is re-enabled:
 *   1. the URL policy (http only to loopback),
 *   2. `inferenceFetch` and a real model-server sink refuse before any network I/O,
 *   3. the sandbox gate never yields a direct candidate, whatever the Host advertises,
 *   4. the Host never advertises a direct LAN endpoint,
 *   5. static: every request to a model-server path in Electron main goes through `inferenceFetch`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/wrdesk-inference-guard', getAppPath: () => '/tmp/wrdesk-inference-guard', isPackaged: false },
}))
vi.mock('../orchestrator/orchestratorModeStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../orchestrator/orchestratorModeStore')>()),
  getInstanceId: () => 'dev-host-1',
}))
vi.mock('../llm/local-llm-manager', () => ({
  localLlmManager: { getBaseUrl: () => 'http://127.0.0.1:8080' },
}))

// Load order as in the app: the target list first (it closes the p2pEndpointRepair import cycle).
import '../internalInference/listInferenceTargets'
import {
  PlainHttpInferenceRefusedError,
  inferenceFetch,
  inferenceUrlRefusal,
} from '../llm/inferenceEndpointPolicy'
import { fetchLlamacppModelsJson } from '../internalInference/hostAiOllamaNativeDiscovery'
import {
  evaluateSandboxHostAiOllamaDirectFromCapabilitiesWire,
  evaluateSandboxHostAiOllamaDirectFromPolicyResponse,
  getSandboxOllamaDirectRouteCandidate,
} from '../internalInference/sandboxHostAiOllamaDirectCandidate'
import { buildHostOllamaDirectAdvertisement } from '../internalInference/hostAiOllamaDirectAdvertisement'
import type { InternalInferenceCapabilitiesResultWire } from '../internalInference/types'

const LAN_MODEL_SERVER = 'http://192.168.178.28:8080'

describe('1 · URL policy: plain HTTP only to loopback', () => {
  it.each([
    `${LAN_MODEL_SERVER}/v1/chat/completions`,
    `${LAN_MODEL_SERVER}/v1/models`,
    'http://10.0.0.5:11434/api/chat',
    'http://host-pc.local:8080/v1/chat/completions',
    'http://[fe80::1]:8080/v1/models',
    'http://0.0.0.0:8080/v1/models',
    'ftp://127.0.0.1/v1/models',
  ])('refuses %s', (url) => {
    expect(inferenceUrlRefusal(url)).not.toBeNull()
  })

  it.each([
    'http://127.0.0.1:8080/v1/chat/completions',
    'http://localhost:11434/api/embed',
    'http://[::1]:8080/v1/models',
    'https://api.openai.com/v1/chat/completions',
  ])('allows %s', (url) => {
    expect(inferenceUrlRefusal(url)).toBeNull()
  })
})

describe('2 · refusal happens before any network I/O', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('{"data":[]}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('inferenceFetch refuses a LAN model server and never calls fetch', async () => {
    await expect(
      inferenceFetch('test', `${LAN_MODEL_SERVER}/v1/chat/completions`, { method: 'POST', body: '{}' }),
    ).rejects.toBeInstanceOf(PlainHttpInferenceRefusedError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('local inference is untouched: loopback goes through', async () => {
    await inferenceFetch('test', 'http://127.0.0.1:8080/v1/models')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('the model-list sink (fetchLlamacppModelsJson) refuses a LAN base without I/O', async () => {
    const r = await fetchLlamacppModelsJson(LAN_MODEL_SERVER)
    expect(r.ok).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    await fetchLlamacppModelsJson('http://127.0.0.1:8080')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('3 · the sandbox gate never yields a direct target on another device', () => {
  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => {}))
  afterEach(() => vi.restoreAllMocks())

  it('ignores a fully valid Host advertisement (capabilities wire)', () => {
    evaluateSandboxHostAiOllamaDirectFromCapabilitiesWire({
      handshakeId: 'hs-guard-1',
      currentDeviceId: 'dev-sandbox-1',
      peerHostDeviceId: 'dev-host-1',
      wire: {
        ollama_direct_available: true,
        ollama_direct_base_url: LAN_MODEL_SERVER,
        endpoint_owner_device_id: 'dev-host-1',
      } as unknown as InternalInferenceCapabilitiesResultWire,
    })
    expect(getSandboxOllamaDirectRouteCandidate('hs-guard-1')).toBeUndefined()
  })

  it('ignores a fully valid Host advertisement (policy response)', () => {
    evaluateSandboxHostAiOllamaDirectFromPolicyResponse({
      handshakeId: 'hs-guard-2',
      currentDeviceId: 'dev-sandbox-1',
      peerHostDeviceId: 'dev-host-1',
      ollamaDirectAvailable: true,
      ollamaDirectBaseUrl: LAN_MODEL_SERVER,
      endpointOwnerDeviceId: 'dev-host-1',
    })
    expect(getSandboxOllamaDirectRouteCandidate('hs-guard-2')).toBeUndefined()
  })
})

describe('4 · the Host never advertises a direct LAN endpoint', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response('{"data":[{"id":"m"}]}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('returns available=false with no URL or LAN address, even with a reachable local model server', async () => {
    const adv = await buildHostOllamaDirectAdvertisement('192.168.178.40', {
      peer_device_id: 'dev-sandbox-1',
      localTagsPrefetch: { ok: true, json: { data: [{ id: 'm' }] } },
    })
    expect(adv.available).toBe(false)
    expect(adv.base_url).toBeNull()
    expect(adv.host_lan_ip).toBeNull()
  })

  it('the policy response carries no direct LAN URL', () => {
    const src = readFileSync(join(__dirname, '..', 'internalInference', 'p2pHostPolicyGet.ts'), 'utf8')
    expect(src).not.toMatch(/buildHostOllamaDirectBaseUrl\s*\(/)
    expect(src).toMatch(/const ollamaDirectAvailable = false/)
  })
})

describe('5 · static: model-server requests in Electron main go through inferenceFetch', () => {
  const MAIN = join(__dirname, '..')
  /** A string literal that names a model-server path (chat, completions, embeddings, model lists). */
  const MODEL_SERVER_PATH =
    /[`'"][^`'"\n]*\/(v1\/(chat\/completions|completions|models|embeddings)|api\/(chat|generate|tags|embed|embeddings))\b[^`'"\n]*[`'"]/
  const BARE_FETCH = /(?<![\w.$])fetch\(/

  function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) {
        if (name === '__tests__' || name === 'node_modules') continue
        out.push(...sourceFiles(p))
      } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
        out.push(p)
      }
    }
    return out
  }

  it('finds no bare fetch() to a model server', () => {
    const offenders: string[] = []
    let scanned = 0
    for (const file of sourceFiles(MAIN)) {
      const rel = relative(MAIN, file).split(sep).join('/')
      if (rel === 'llm/inferenceEndpointPolicy.ts') continue // the guarded wrapper itself
      const src = readFileSync(file, 'utf8')
      if (!MODEL_SERVER_PATH.test(src)) continue
      scanned++
      const lines = src.split(/\r?\n/)
      lines.forEach((line, i) => {
        const m = BARE_FETCH.exec(line)
        if (!m) return
        const rest = line.slice(m.index + m[0].length).trimStart()
        if (/^[`'"]https:\/\//.test(rest)) return // TLS literal (cloud API)
        if (/inference-guard: control-plane/.test(lines[i - 1] ?? '')) return // reviewed: carries no inference payload
        offenders.push(`${rel}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(scanned).toBeGreaterThan(5)
    expect(offenders).toEqual([])
  })
})

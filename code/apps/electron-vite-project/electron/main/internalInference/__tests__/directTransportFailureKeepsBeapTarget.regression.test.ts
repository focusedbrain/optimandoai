/**
 * Defect 2 (build019 sandbox log, 22:16:40Z): the direct LAN request to the Host model server
 * (`ollama_direct`, `http://<host-lan>:8080/v1/models`) timed out. The list then dropped the whole
 * Host row (`beap_target_available=false`, `available_count=0`) although the data channel was open.
 * Two causes: a failed direct prefetch counted as a reason to skip the BEAP capability probe, and the
 * failure branch replaced the row with "Host Ollama is not reachable" and `continue`d.
 *
 * The transports are independent: a failed direct request disables only the direct lane; the BEAP
 * capability probe over the open data channel runs, and that target stays available.
 * Setup follows `sandbox_lists_remote_ollama_models_even_when_beap_endpoint_missing.regression.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/wrdesk-beap-missing-odl-regression',
    getAppPath: () => '/tmp/wrdesk-beap-missing-odl-regression',
  },
}))

import type { SandboxOllamaDirectTagsFetchResult } from '../sandboxHostAiOllamaDirectTags'
import type { HandshakeRecord } from '../../handshake/types'
import { buildTestSession } from '../../handshake/sessionFactory'
import type { HostAiTransportDeciderResult } from '../transport/decideInternalInferenceTransport'
import * as decideInternalInferenceTransportModule from '../transport/decideInternalInferenceTransport'
import { InternalInferenceErrorCode } from '../errors'
import {
  resetP2pEnsureThrottleCacheForTests,
  resetWebrtcListHostCapsCacheForTests,
  listSandboxHostInternalInferenceTargets,
} from '../listInferenceTargets'
import { resetHostAdvertisedMvpDirectForTests } from '../p2pEndpointRepair'
import {
  resetHostPeerLivePresenceForTests,
  tryRecordHostPeerLivePresenceFromRelayAd,
} from '../hostAiPeerLivePresence'
import { resetP2pInferenceFlagsForTests } from '../p2pInferenceFlags'
import {
  resetHostAiRelayCapabilityCacheForTests,
  setHostAiRelayCapabilityFetchForTests,
} from '../hostAiRelayCapability'

/** Same MVP BEAP string as inference trust case G (`peer_host_endpoint_missing`, poisoned ledger, no relay ad). */
const LOCAL_BEAP_OTHER = 'http://192.168.178.55:51249/beap/ingest'

/** Deterministic transport decider output — handshake trust denies BEAP; ODL prefetch still fills models. */
const peerMissingBeapDeciderStub: HostAiTransportDeciderResult = {
  targetDetected: true,
  selectorPhase: 'ready',
  preferredTransport: 'webrtc_p2p',
  mayUseLegacyHttpFallback: false,
  legacyHttpFallbackViable: false,
  /** Semantics preserved from decision case G against real `decideInternalInferenceTransport`: BEAP ingest path gated. */
  p2pTransportEndpointOpen: true,
  failureCode: null,
  userSafeReason: null,
  hostAiVerifiedDirectHttp: false,
  hostAiRouteResolveFailureCode: null,
  hostAiRouteResolveFailureReason: null,
  inferenceHandshakeTrusted: true,
  inferenceTrustedUrl: null,
  inferenceHandshakeTrustReason: null,
}

const { isHostModeMock, isSandboxModeMock, getOrchestratorModeMock, getInstanceIdMock } = vi.hoisted(() => {
  const isHost = vi.fn(() => false)
  const isSandbox = vi.fn(() => false)
  const getInst = vi.fn(() => 'dev-sand-1')
  const minimal = (mode: 'host' | 'sandbox') => ({
    mode,
    deviceName: 'dev',
    instanceId: 'inst',
    pairingCode: '123456',
    connectedPeers: [] as const,
  })
  const getOrch = vi.fn(() => {
    if (isHost()) return minimal('host')
    if (isSandbox()) return minimal('sandbox')
    return minimal('host')
  })
  return { isHostModeMock: isHost, isSandboxModeMock: isSandbox, getOrchestratorModeMock: getOrch, getInstanceIdMock: getInst }
})

vi.mock('../../orchestrator/orchestratorModeStore', () => ({
  isHostMode: () => isHostModeMock(),
  isSandboxMode: () => isSandboxModeMock(),
  getOrchestratorMode: () => getOrchestratorModeMock(),
  getInstanceId: () => getInstanceIdMock(),
}))

const getCurrentSessionMock = vi.hoisted(() => vi.fn())

vi.mock('../../handshake/ipc', () => ({
  getCurrentSession: () => getCurrentSessionMock(),
}))

const listHandshakeRecordsMock = vi.fn<
  (db: unknown, filter: { state?: string; same_principal?: boolean }) => HandshakeRecord[]
>()
vi.mock('../../handshake/db', () => ({
  listHandshakeRecords: (db: unknown, filter: { state?: string; same_principal?: boolean }) =>
    listHandshakeRecordsMock(db, filter),
}))

const getHandshakeDbMock = vi.fn<() => Promise<object | null>>()
vi.mock('../dbAccess', () => ({
  getHandshakeDbForInternalInference: () => getHandshakeDbMock(),
}))

vi.mock('../../p2p/p2pConfig', () => ({
  getP2PConfig: () => ({
    coordination_url: 'https://coord.test.invalid',
    use_coordination: true,
  }),
  /** Must equal ledger `LOCAL_BEAP_OTHER` for peer_host_endpoint_missing wiring (trust tests). */
  computeLocalP2PEndpoint: () => LOCAL_BEAP_OTHER,
}))

const probeHostInferencePolicyFromSandboxMock = vi.fn()
vi.mock('../sandboxHostUi', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../sandboxHostUi')>()
  return {
    ...mod,
    probeHostInferencePolicyFromSandbox: (hid: string, o?: { correlationChain?: string }) =>
      probeHostInferencePolicyFromSandboxMock(hid, o),
  }
})
const listHostCapabilitiesMock = vi.hoisted(() => vi.fn())
vi.mock('../transport/internalInferenceTransport', () => ({
  listHostCapabilities: (...a: unknown[]) => listHostCapabilitiesMock(...a),
}))

function capabilitiesWire() {
  return {
    type: 'internal_inference_capabilities_result' as const,
    schema_version: 1,
    request_id: 'caps-1',
    handshake_id: 'hs-internal-1',
    sender_device_id: 'dev-host-coord-1',
    target_device_id: 'dev-sand-coord-1',
    created_at: new Date().toISOString(),
    host_computer_name: 'Host-PC',
    host_pairing_code: '123456',
    policy_enabled: true,
    active_local_llm: { provider: 'ollama' as const, model: 'model-a', label: 'A', enabled: true },
    active_chat_model: 'model-a',
    models: [{ provider: 'ollama' as const, model: 'model-a', label: 'A', enabled: true }],
  }
}

const odTimeout = (): SandboxOllamaDirectTagsFetchResult => ({
  classification: 'transport_unavailable',
  ok: false,
  http_status: null,
  models_count: 0,
  models: [],
  error_code: 'timeout',
  duration_ms: 5_000,
  cache_hit: false,
  inflight_reused: false,
})
const fetchOdTagsMock = vi.hoisted(() => vi.fn())
const getSandboxOdlCandMock = vi.hoisted(() =>
  vi.fn((hid: string) => ({
    route_kind: 'ollama_direct' as const,
    handshake_id: String(hid ?? '').trim(),
    base_url: 'http://192.168.178.28:8080/',
    endpoint_owner_device_id: 'dev-host-coord-1',
    peer_host_device_id: 'dev-host-coord-1',
    validated_at_ms: Date.now(),
  })),
)

vi.mock('../sandboxHostAiOllamaDirectTags', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../sandboxHostAiOllamaDirectTags')>()
  return {
    ...mod,
    fetchSandboxOllamaDirectTags: fetchOdTagsMock,
  }
})

vi.mock('../sandboxHostAiOllamaDirectCandidate', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../sandboxHostAiOllamaDirectCandidate')>()
  return {
    ...mod,
    getSandboxOllamaDirectRouteCandidate: getSandboxOdlCandMock,
  }
})

const getSessionStateListMock = vi.hoisted(() => vi.fn(() => null as any))
const ensureSessionListMiniMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    handshakeId: 'hs-internal-1',
    sessionId: 'p2p-mini',
    phase: 'ready' as const,
    p2pUiPhase: 'ready' as const,
    lastErrorCode: null,
    connectedAt: Date.now(),
    updatedAt: Date.now(),
    signalingExpiresAt: null,
    boundLocalDeviceId: 'dev-sand-coord-1',
    boundPeerDeviceId: 'dev-host-coord-1',
  }),
)
vi.mock('../p2pSession/p2pInferenceSessionManager', () => ({
  P2P_SIGNALING_WINDOW_MS: 120_000,
  P2pSessionPhase: {
    idle: 'idle',
    signaling: 'signaling',
    connecting: 'connecting',
    datachannel_open: 'datachannel_open',
    ready: 'ready',
    failed: 'failed',
    closed: 'closed',
  },
  ensureHostAiP2pSession: (...a: unknown[]) => ensureSessionListMiniMock(...a),
  evictHostAiP2pSessionForStuckListCache: vi.fn(),
  subscribeSessionState: vi.fn(() => () => {}),
  getSessionState: (...a: unknown[]) => getSessionStateListMock(...a),
}))

const isDcUpListMock = vi.hoisted(() => vi.fn(() => false))
vi.mock('../p2pSession/p2pSessionWait', () => ({
  HOST_AI_CAPABILITY_DC_WAIT_MS: 8_000,
  isP2pDataChannelUpForHandshake: (hid: string) => isDcUpListMock(hid),
  p2pCapabilityDcWaitOutcomeLogReason: () => 'timeout',
  waitForP2pDataChannelOpenOrTerminal: vi.fn(async () => ({ ok: false as const, reason: 'dc_open_timeout' as const })),
}))

/** Same principal — internal Sandbox ↔ Host handshake. */
function party(uid: string) {
  return { email: `${uid}@test.dev`, wrdesk_user_id: uid, iss: 'https://idp', sub: `sub-${uid}` }
}

function handshakeBeapPoisonedSandboxLedgerNoPeerAd(): HandshakeRecord {
  return {
    handshake_id: 'hs-internal-1',
    relationship_id: 'rel-1',
    state: 'ACTIVE',
    local_role: 'initiator',
    initiator: party('same'),
    acceptor: party('same'),
    initiator_device_role: 'sandbox',
    acceptor_device_role: 'host',
    /** Align with inferenceHandshakeTrust wiring tests — matches getInstanceId in beforeEach */
    initiator_coordination_device_id: 'dev-sand-coord-1',
    acceptor_coordination_device_id: 'dev-host-coord-1',
    internal_coordination_identity_complete: true,
    same_principal: true,
    /** Poisoned MVP row — equals local MVP BEAP; no peer-Host verified BEAP ⇒ peer_host_endpoint_missing when no relay ad */
    p2p_endpoint: LOCAL_BEAP_OTHER,
    local_p2p_auth_token: 'tok-local',
    counterparty_p2p_token: 'bearer-g',
    acceptor_device_name: 'Host-PC',
    initiator_device_name: 'Sandbox-PC',
    internal_peer_pairing_code: '123456',
    sharing_mode: null,
    reciprocal_allowed: false,
    tier_snapshot: {} as unknown,
    current_tier_signals: {} as unknown,
    last_seq_sent: 0,
    last_seq_received: 0,
    last_capsule_hash_sent: '',
    last_capsule_hash_received: '',
    effective_policy: {} as unknown,
    external_processing: {} as unknown,
    created_at: '2020-01-01',
    activated_at: '2020-01-01',
    expires_at: null,
    revoked_at: null,
    revocation_source: null,
    initiator_wrdesk_policy_hash: '',
    initiator_wrdesk_policy_version: '',
    acceptor_wrdesk_policy_hash: null,
    acceptor_wrdesk_policy_version: null,
    initiator_context_commitment: null,
    acceptor_context_commitment: null,
  } as HandshakeRecord
}

describe('Defect 2 — a failed direct request disables only the direct lane', () => {
  let decideSpy: ReturnType<typeof vi.spyOn<typeof decideInternalInferenceTransportModule, 'decideInternalInferenceTransport'>>

  beforeEach(() => {
    vi.unstubAllEnvs()
    resetHostAiRelayCapabilityCacheForTests()
    setHostAiRelayCapabilityFetchForTests(async () => new Response('', { status: 404 }))
    resetWebrtcListHostCapsCacheForTests()
    resetP2pEnsureThrottleCacheForTests()
    vi.stubEnv('WRDESK_P2P_INFERENCE_ENABLED', '1')
    vi.stubEnv('WRDESK_P2P_INFERENCE_WEBRTC_ENABLED', '1')
    vi.stubEnv('WRDESK_P2P_INFERENCE_SIGNALING_ENABLED', '1')
    vi.stubEnv('WRDESK_P2P_INFERENCE_HTTP_FALLBACK', '0')
    resetP2pInferenceFlagsForTests()
    resetHostAdvertisedMvpDirectForTests()
    resetHostPeerLivePresenceForTests()
    isHostModeMock.mockReturnValue(false)
    isSandboxModeMock.mockReturnValue(true)
    getHandshakeDbMock.mockResolvedValue({})
    getInstanceIdMock.mockReturnValue('dev-sand-coord-1')
    getCurrentSessionMock.mockReturnValue(
      buildTestSession({
        wrdesk_user_id: 'same',
        email: 'same@test.dev',
        iss: 'https://idp',
        sub: 'sub-same',
      }),
    )
    fetchOdTagsMock.mockImplementation(async () => odTimeout())
    listHostCapabilitiesMock.mockResolvedValue({ ok: true, wire: capabilitiesWire() })
    decideSpy = vi
      .spyOn(decideInternalInferenceTransportModule, 'decideInternalInferenceTransport')
      .mockReturnValue(peerMissingBeapDeciderStub)
    listHandshakeRecordsMock.mockReturnValue([handshakeBeapPoisonedSandboxLedgerNoPeerAd()])
    const hs = handshakeBeapPoisonedSandboxLedgerNoPeerAd()
    tryRecordHostPeerLivePresenceFromRelayAd(hs.handshake_id, hs, {
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      host_ai_route: {
        publisher_wrdesk_user_id: 'same',
        publisher_iss: 'https://idp',
        publisher_sub: 'sub-same',
      },
    })
    /** Synthetic probe fallback should not shadow ODL enumeration when prefetch succeeded */
    probeHostInferencePolicyFromSandboxMock.mockResolvedValue({
      ok: false,
      code: InternalInferenceErrorCode.HOST_DIRECT_P2P_UNAVAILABLE,
      message: 'probe_fail_but_odl_bypass_should_heal',
      directP2pAvailable: false,
    })
    isDcUpListMock.mockReturnValue(true)
  })

  afterEach(() => {
    decideSpy?.mockRestore()
    vi.unstubAllEnvs()
    setHostAiRelayCapabilityFetchForTests(null)
    resetHostAiRelayCapabilityCacheForTests()
    resetP2pInferenceFlagsForTests()
    resetHostAdvertisedMvpDirectForTests()
    vi.clearAllMocks()
  })

  it('keeps the BEAP target available when the direct /v1/models request times out', async () => {
    const logs: string[] = []
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg?: unknown, ...rest: unknown[]) => {
      logs.push(typeof msg === 'string' ? `${msg} ${rest.join(' ')}` : String(msg))
    })
    const r = await listSandboxHostInternalInferenceTargets()
    logSpy.mockRestore()

    expect(fetchOdTagsMock).toHaveBeenCalled()
    // The BEAP capability probe over the open data channel ran; the failed direct request did not skip it.
    expect(listHostCapabilitiesMock).toHaveBeenCalled()
    expect(r.ok).toBe(true)
    const ts = r.targets ?? []
    expect(ts.length).toBe(1)
    const t = ts[0]!
    expect(t.available).toBe(true)
    expect(t.model).toBe('model-a')
    expect(t.beapReady).toBe(true)
    expect(t.host_ai_target_status).toBe('beap_ready')
    // Only the direct lane is disabled.
    expect(t.canUseOllamaDirect).toBe(false)
    expect(t.ollamaDirectReady).toBe(false)
    expect(t.execution_transport).not.toBe('ollama_direct')
    expect(ts.some((x) => x.label === 'Host Ollama is not reachable from this device.')).toBe(false)

    expect(logs.some((l) => l.includes('action=direct_lane_dropped_beap_continues'))).toBe(true)
    expect(logs.some((l) => /beap_target_available=true .*ollama_direct_available=false/.test(l))).toBe(true)
    const listDone = logs.find((l) => l.includes('[HOST_INFERENCE_TARGETS]') && l.includes('list_done'))
    expect(listDone).toMatch(/available_count=1\b/)
    expect(listDone).toMatch(/beap_ready_count=1\b/)
    expect(listDone).toMatch(/ollama_direct_count=0\b/)
  })
})

/**
 * Authoritative Host AI / Sandbox internal transport and selector policy.
 * - Handshake trust → targetDetected
 * - Feature flags + session → P2P vs legacy HTTP
 * - p2p_endpoint (direct / relay) only gates legacy HTTP POST; relay does not block target or P2P when stack is on
 *
 * List targets and intent routing must not branch on p2p_endpoint_kind alone; use this result.
 */
import { InternalInferenceErrorCode } from '../errors'
import { relayWireContractRefusal } from '../../p2p/relayWireContractState'
import { isHostSandboxPairEligible } from '../hostAiInternalPairingLedger'
import { getP2pInferenceFlags, isWebRtcHostAiArchitectureEnabled, type P2pInferenceFlagSnapshot } from '../p2pInferenceFlags'
import {
  coordinationDeviceIdForHandshakeDeviceRole,
  p2pEndpointKind,
  p2pEndpointMvpClass,
  canPostInternalInferenceHttpToP2pEndpointIngest,
  deriveInternalHostAiPeerRoles,
  handshakeSamePrincipal,
  internalInferenceEndpointGateOk,
  type P2pMvpEndpointClass,
} from '../policy'
import { getInstanceId } from '../../orchestrator/orchestratorModeStore'
import { getSessionState, P2pSessionPhase, type P2pSessionState } from '../p2pSession/p2pInferenceSessionManager'
import { isP2pDataChannelUpForHandshake } from '../p2pSession/p2pSessionWait'
import type { HandshakeRecord } from '../../handshake/types'
import {
  clearHostAdvertisedMvpDirectForHandshake,
  getHostPublishedMvpDirectP2pIngestUrl,
  ingestUrlMatchesThisDevicesMvpDirectBeap,
  normalizeP2pIngestUrl,
  peekHostAdvertisedMvpDirectEntry,
  resolveSandboxToHostHttpDirectIngest,
} from '../p2pEndpointRepair'
import {
  inferenceDirectHttpTrust,
  type InferenceDirectHttpTrustReason,
} from './inferenceDirectHttpTrust'
import {
  hostAiCanonicalDirectHttpViable,
  resolveHostAiRoute,
  type HostAiCanonicalRouteResolveInput,
  type HostAiPeerDirectAdvertisement,
} from './hostAiRouteResolve'

const L = '[HOST_AI_TRANSPORT]'

export type HostAiOperationContext = 'list_targets' | 'capabilities' | 'request' | 'result'

export type HostAiSelectorPhase =
  | 'hidden'
  | 'detected'
  | 'connecting'
  | 'ready'
  | 'blocked'
  | 'p2p_unavailable'
  | 'legacy_http_available'
  | 'legacy_http_invalid'
  | 'policy_disabled'
  | 'no_model'

/**
 * Inference wire the selector may prefer. Plaintext `legacy_http` (Sandbox→Host `:51249`/`:11434`)
 * has been removed — the only Sandbox→Host inference transports are the **sealed relay**
 * (`sealed_relay`, whole-response capsule) and the WebRTC data channel (`webrtc_p2p`, accelerator).
 * If neither is available the selector returns `none` (fail-closed) — never a plaintext option.
 */
export type HostAiPreferredTransport = 'webrtc_p2p' | 'sealed_relay' | 'none'

export type HandshakeDerivedRoles = {
  /** Ledger says local sandbox ↔ remote host. */
  ledgerSandboxToHost: boolean
  samePrincipal: boolean
  internalIdentityComplete: boolean
  peerHostDeviceIdPresent: boolean
}

export type LegacyEndpointInfo = {
  p2pEndpointKind: 'direct' | 'relay' | 'missing' | 'invalid'
  mayPostInternalInferenceHttpToIngest: boolean
  mvpClassForLog: P2pMvpEndpointClass
  /** Result of `internalInferenceEndpointGateOk` — direct BEAP or relay+full P2P stack. */
  p2pEndpointGateOpen: boolean
}

export type HostPolicyState = {
  allowSandboxInference: boolean | null
  hasActiveModel: boolean | null
}

export type HostAiSessionStateInput = {
  handshakeId: string
  p2pSession: P2pSessionState | null
  dataChannelUp: boolean
}

export type HostAiTransportDeciderInput = {
  operationContext: HostAiOperationContext
  handshakeRecord: HandshakeRecord | null
  handshakeDerivedRoles: HandshakeDerivedRoles
  featureFlags: P2pInferenceFlagSnapshot
  sessionState: HostAiSessionStateInput | null
  legacyEndpointInfo: LegacyEndpointInfo
  hostPolicyState: HostPolicyState | null
  /**
   * Coordination GET /health `host_ai_p2p_signaling` — required when `legacyEndpointInfo.p2pEndpointKind === 'relay'`
   * and the full P2P stack is on. Omitted or `'na'` is treated as not applicable (non-relay or stack off).
   */
  relayHostAiP2pSignaling?: 'supported' | 'missing' | 'na' | 'wire_contract_mismatch'
  /**
   * Populated by `buildHostAiTransportDeciderInput` from the canonical Host AI route resolver.
   * Manual unit tests may set these to exercise internal Sandbox→Host branches.
   */
  hostAiVerifiedDirectHttp?: boolean
  hostAiVerifiedDirectIngestUrl?: string | null
  hostAiRouteResolveFailureCode?: string | null
  hostAiRouteResolveFailureReason?: string | null
  /**
   * Handshake + bearer + private-LAN URL inference trust (no BEAP advertisement).
   * Set by `buildHostAiTransportDeciderInput` / `computeHostAiRouteFieldsForDecider`.
   */
  inferenceHandshakeTrusted?: boolean
  inferenceTrustedUrl?: string | null
  /** From {@link inferenceDirectHttpTrust} / sandbox resolve — surfaced on decider results for diagnostics. */
  inferenceHandshakeTrustReason?: InferenceDirectHttpTrustReason | null
}

export type HostAiTransportDeciderResult = {
  targetDetected: boolean
  selectorPhase: HostAiSelectorPhase
  /** Intent routing hint; for list_targets mirrors best-effort P2P vs HTTP. */
  preferredTransport: HostAiPreferredTransport
  /**
   * Optional machine-readable branch token for logs/diagnostics (not user-facing).
   * e.g. `internal_direct_http_preferred` when direct private-LAN BEAP URL wins over WebRTC.
   */
  reason?: string
  /**
   * `WRDESK_P2P_INFERENCE_HTTP_FALLBACK` only. Does not imply legacy HTTP will succeed (see `legacyHttpFallbackViable`).
   */
  mayUseLegacyHttpFallback: boolean
  /**
   * True when HTTP fallback is both **allowed** and the ledger has a valid **direct** BEAP ingest for POST.
   * Isolated from Host discovery: only describes legacy fallback readiness.
   */
  legacyHttpFallbackViable: boolean
  /**
   * True when WebRTC+signaling path may be attempted (incl. relay as signaling URL).
   * Do not re-derive from p2p_endpoint_kind in callers; use this for intent gating.
   */
  p2pTransportEndpointOpen: boolean
  failureCode: string | null
  userSafeReason: string | null
  /** Verified peer-Host direct BEAP for sandbox→Host (not syntactic ledger `p2p_endpoint`). */
  hostAiVerifiedDirectHttp: boolean
  hostAiRouteResolveFailureCode: string | null
  hostAiRouteResolveFailureReason: string | null
  inferenceHandshakeTrusted: boolean
  inferenceTrustedUrl: string | null
  inferenceHandshakeTrustReason: InferenceDirectHttpTrustReason | null
}

export type HostAiTransportAuthoritative =
  | {
      kind: 'webrtc_p2p'
      phase: 'connecting' | 'ready' | 'failed'
      allowLegacyHttpProbe: false
    }
  | { kind: 'sealed_relay'; phase: 'available'; allowLegacyHttpProbe: false }
  | { kind: 'none'; phase: 'disabled' | 'unavailable'; allowLegacyHttpProbe: false }

/**
 * One authoritative result for gating HTTP capability probes: when `kind === 'webrtc_p2p'`,
 * callers must not POST/GET the relay or direct legacy inference HTTP paths (use P2P/DC or wait).
 */
export function mapTrustReasonToInferenceFailureCode(reason: InferenceDirectHttpTrustReason | null): string {
  switch (reason) {
    case 'peer_host_endpoint_missing':
      return InternalInferenceErrorCode.HOST_AI_DIRECT_PEER_BEAP_MISSING
    case 'not_sandbox_to_host':
      return InternalInferenceErrorCode.HOST_AI_ROLE_MISMATCH
    case 'identity_not_complete':
      return InternalInferenceErrorCode.HOST_AI_IDENTITY_INCOMPLETE
    case 'missing_bearer_token':
      return InternalInferenceErrorCode.HOST_AI_BEARER_MISSING
    default:
      return InternalInferenceErrorCode.HOST_AI_UNTRUSTED
  }
}

export function decideHostAiTransport(
  d: HostAiTransportDeciderResult,
): HostAiTransportAuthoritative {
  if (d.selectorPhase === 'blocked') {
    return { kind: 'none', phase: 'unavailable', allowLegacyHttpProbe: false }
  }
  if (d.preferredTransport === 'webrtc_p2p') {
    let ph: 'connecting' | 'ready' | 'failed' = 'connecting'
    if (d.selectorPhase === 'ready') ph = 'ready'
    else if (d.selectorPhase === 'p2p_unavailable' && d.failureCode) ph = 'failed'
    return { kind: 'webrtc_p2p', phase: ph, allowLegacyHttpProbe: false }
  }
  if (d.preferredTransport === 'sealed_relay') {
    return {
      kind: 'sealed_relay',
      phase: 'available',
      allowLegacyHttpProbe: false,
    }
  }
  if (d.selectorPhase === 'policy_disabled' || d.failureCode === 'HOST_POLICY_DISABLED') {
    return { kind: 'none', phase: 'disabled', allowLegacyHttpProbe: false }
  }
  return { kind: 'none', phase: 'unavailable', allowLegacyHttpProbe: false }
}

function p2pStackEnabled(f: P2pInferenceFlagSnapshot): boolean {
  return f.p2pInferenceEnabled && f.p2pInferenceWebrtcEnabled && f.p2pInferenceSignalingEnabled
}

/**
 * True when `p2p_endpoint` is http(s) to an RFC1918-style IPv4 host (10/8, 192.168/16, 172.16–31/12).
 * Follow-up: pair with a short TCP/HEAD reachability probe; on failure log `[DIRECT_HTTP_PROBE_FAIL]`
 * and fall through to WebRTC instead of preferring this path.
 */
function isPrivateLanHttpBeapUrl(p2pEndpoint: string | null | undefined): boolean {
  const raw = String(p2pEndpoint ?? '').trim()
  if (!raw) return false
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
  const host = u.hostname
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  const c = Number(m[3])
  const d = Number(m[4])
  if ([a, b, c, d].some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

function isInternalTrustedSandboxHost(
  hr: HandshakeRecord | null | undefined,
  trust: boolean,
  roles: HandshakeDerivedRoles,
): boolean {
  return Boolean(hr && hr.same_principal === true && trust && roles.ledgerSandboxToHost)
}

type HostAdvertisedPeek = ReturnType<typeof peekHostAdvertisedMvpDirectEntry>

/**
 * Prefer {@link peekHostAdvertisedMvpDirectEntry} (live relay/header/hydration). If missing or malformed,
 * fall back to persisted `p2p_endpoint` for the same handshake so `resolveHostAiRoute` is not blind
 * after a cold start (Layer 2).
 */
export function buildPeerDirectAdvertisement(
  db: unknown,
  mapEntry: HostAdvertisedPeek,
  record: HandshakeRecord,
): HostAiPeerDirectAdvertisement | null {
  if (mapEntry) {
    const url = (mapEntry.url ?? '').trim()
    const owner = String(mapEntry.ownerDeviceId ?? '').trim()
    if (url && owner) {
      return { url: normalizeP2pIngestUrl(url), ownerDeviceId: owner, source: 'memory_map' }
    }
  }

  const ledgerRaw = (record.p2p_endpoint ?? '').trim()
  const ledgerOwner = (coordinationDeviceIdForHandshakeDeviceRole(record, 'host') ?? '').trim()
  if (!ledgerRaw || !ledgerOwner) return null

  const lower = ledgerRaw.toLowerCase()
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) return null
  if (!ledgerRaw.includes('/beap/')) return null

  const dbAny = db as any
  if (db && p2pEndpointKind(dbAny, ledgerRaw) === 'relay') return null
  if (db && p2pEndpointMvpClass(dbAny, ledgerRaw) !== 'direct_lan') return null
  if (db && ingestUrlMatchesThisDevicesMvpDirectBeap(dbAny, ledgerRaw)) return null

  return {
    url: normalizeP2pIngestUrl(ledgerRaw),
    ownerDeviceId: ledgerOwner,
    source: 'ledger_fallback',
  }
}

export function buildHostAiCanonicalRouteResolveInputForDecider(
  db: unknown,
  handshakeRecord: HandshakeRecord,
  sessionState: HostAiSessionStateInput | null,
  relayHostAiP2pSignaling: 'supported' | 'missing' | 'na' | 'wire_contract_mismatch',
  legacyEndpointInfo: LegacyEndpointInfo,
  options?: {
    /**
     * When true, the ledger `p2p_endpoint` is NOT used as a fallback for `peerDirectAdvertisement`.
     * Only a live memory-map entry from `peekHostAdvertisedMvpDirectEntry` is accepted.
     * Use when the HTTP probe is suppressed and the route resolver must determine "no peer BEAP"
     * without relying on an unverified ledger URL (e.g., P2P disabled + no peer-advertised map entry).
     */
    suppressLedgerFallbackPeerAd?: boolean
  },
): HostAiCanonicalRouteResolveInput {
  const hid = String(handshakeRecord.handshake_id ?? '').trim()
  const localId = getInstanceId().trim()
  const peerHost = (coordinationDeviceIdForHandshakeDeviceRole(handshakeRecord, 'host') ?? '').trim()
  const roles = deriveInternalHostAiPeerRoles(handshakeRecord, localId)
  const ent = peekHostAdvertisedMvpDirectEntry(hid)
  const peerDirectAdvertisement =
    options?.suppressLedgerFallbackPeerAd
      ? ent
        ? buildPeerDirectAdvertisement(db, ent, handshakeRecord)
        : null
      : buildPeerDirectAdvertisement(db, ent, handshakeRecord)
  const p2pKind = legacyEndpointInfo.p2pEndpointKind
  const relayAttested = p2pKind === 'relay' && relayHostAiP2pSignaling === 'supported'
  return {
    handshakeId: hid,
    localDeviceId: localId,
    peerHostDeviceId: peerHost,
    record: handshakeRecord,
    roles,
    webrtc: sessionState
      ? {
          dataChannelUp: sessionState.dataChannelUp,
          sessionHandshakeId: sessionState.handshakeId,
          boundPeerDeviceId: sessionState.p2pSession?.boundPeerDeviceId
            ? String(sessionState.p2pSession.boundPeerDeviceId).trim() || null
            : null,
        }
      : null,
    peerDirectAdvertisement,
    localBeapEndpoint: getHostPublishedMvpDirectP2pIngestUrl(db as any),
    relay: {
      serverAttestedAvailable: relayAttested,
      relayEndpointUrl: p2pKind === 'relay' ? handshakeRecord.p2p_endpoint : null,
    },
    ledgerP2pEndpoint: handshakeRecord.p2p_endpoint,
  }
}

function computeHostAiRouteFieldsForDecider(
  db: unknown,
  handshakeRecord: HandshakeRecord,
  sessionState: HostAiSessionStateInput | null,
  relayHostAiP2pSignaling: 'supported' | 'missing' | 'na' | 'wire_contract_mismatch',
  legacyEndpointInfo: LegacyEndpointInfo,
): Pick<
  HostAiTransportDeciderInput,
  | 'hostAiVerifiedDirectHttp'
  | 'hostAiVerifiedDirectIngestUrl'
  | 'hostAiRouteResolveFailureCode'
  | 'hostAiRouteResolveFailureReason'
  | 'inferenceHandshakeTrusted'
  | 'inferenceTrustedUrl'
  | 'inferenceHandshakeTrustReason'
> {
  const hid = String(handshakeRecord.handshake_id ?? '').trim()
  // Compute probe-skip guard before building the canonical so the same flag can gate
  // both the HTTP-probe call AND the direct-HTTP "verified" flag. When the probe is
  // suppressed due to DC being up or P2P being fully disabled with no peer-map entry,
  // the ledger-fallback peer advertisement is not trusted evidence for direct HTTP.
  const peekEnt = peekHostAdvertisedMvpDirectEntry(hid)
  const skipHttpProbe =
    sessionState?.dataChannelUp === true ||
    (!getP2pInferenceFlags().p2pInferenceEnabled && !peekEnt)
  // When P2P is off and there is no memory-map peer advertisement, suppress the ledger
  // fallback so the route resolver surfaces HOST_AI_DIRECT_PEER_BEAP_MISSING instead of
  // treating the raw `p2p_endpoint` as a verified peer ingest address.
  const suppressLedgerFallback = skipHttpProbe && sessionState?.dataChannelUp !== true
  const canonical = buildHostAiCanonicalRouteResolveInputForDecider(
    db,
    handshakeRecord,
    sessionState,
    relayHostAiP2pSignaling,
    legacyEndpointInfo,
    { suppressLedgerFallbackPeerAd: suppressLedgerFallback },
  )
  // Do not mark direct HTTP as "verified" via a ledger-fallback entry when the probe is
  // suppressed — the call-site resolver surfaces the correct error code instead.
  const verified = !skipHttpProbe && hostAiCanonicalDirectHttpViable(canonical)
  let ingestUrl: string | null = null
  if (verified && canonical.peerDirectAdvertisement?.url?.trim()) {
    ingestUrl = normalizeP2pIngestUrl(canonical.peerDirectAdvertisement.url.trim())
  }
  let failCode: string | null = null
  let failReason: string | null = null
  if (!verified) {
    const res = resolveHostAiRoute(canonical, { emitLog: false })
    if (!res.ok) {
      failCode = res.code
      failReason = res.reason
    } else {
      failCode = InternalInferenceErrorCode.HOST_AI_DIRECT_PEER_BEAP_MISSING
      failReason = 'no_verified_peer_direct_http'
    }
  }
  const inferenceTrust = (() => {
    const roles = canonical.roles
    const token = handshakeRecord.counterparty_p2p_token ?? null
    const localBeap = getHostPublishedMvpDirectP2pIngestUrl(db as any)

    if (roles.ok && roles.localRole === 'sandbox' && roles.peerRole === 'host') {
      const cur = getInstanceId().trim()
      const peerHostDev = (coordinationDeviceIdForHandshakeDeviceRole(handshakeRecord, 'host') ?? '').trim()
      // peekEnt and skipHttpProbe are captured from the outer scope.
      if (
        peekEnt?.ownerDeviceId &&
        String(peekEnt.ownerDeviceId).trim() === cur &&
        peerHostDev &&
        String(peekEnt.ownerDeviceId).trim() !== peerHostDev
      ) {
        console.log(
          `[HOST_AI_ENDPOINT_REJECTED] handshake=${hid} reason=local_endpoint_for_peer_host_candidate endpoint_owner_device_id=${String(peekEnt.ownerDeviceId).trim()}`,
        )
        clearHostAdvertisedMvpDirectForHandshake(hid)
      }

      /**
       * Trust is handshake-bound (see `inferenceDirectHttpTrust`); the resolve result only feeds
       * the legacy `normalizedUrl` (direct-LAN diagnostics). A denied resolve no longer denies
       * trust — sealed_relay needs no peer LAN endpoint. LAN deprecated, see Teil B.
       */
      let sandboxPeerLanEndpoint: string | null = null
      if (!skipHttpProbe) {
        const res = resolveSandboxToHostHttpDirectIngest(db as any, hid, handshakeRecord, '')
        if (res.ok) {
          sandboxPeerLanEndpoint = res.url
        } else {
          console.log(
            `[HOST_AI_ENDPOINT_REJECTED] handshake=${hid} reason=sandbox_resolve_denied deny_detail=${res.host_ai_endpoint_deny_detail} code=${res.code} (non-gating: trust is handshake_bound)`,
          )
        }
      }
      return inferenceDirectHttpTrust({
        handshakeRecord,
        roles,
        counterpartyP2pToken: token,
        localBeapEndpoint: localBeap,
        sandboxPeerLanEndpoint,
      })
    }

    return inferenceDirectHttpTrust({
      handshakeRecord,
      roles: canonical.roles,
      counterpartyP2pToken: token,
      localBeapEndpoint: localBeap,
    })
  })()
  console.log(
    `[INFERENCE_TRUST_DEBUG] handshake=${handshakeRecord.handshake_id} ` +
      `trusted=${inferenceTrust.trusted} reason=${inferenceTrust.reason} ` +
      `state=${handshakeRecord.state} ` +
      `same_principal=${handshakeRecord.same_principal === true} ` +
      `identity_complete=${handshakeRecord.internal_coordination_identity_complete} ` +
      `p2p_endpoint=${handshakeRecord.p2p_endpoint ?? 'null'} ` +
      `bearer_present=${Boolean(handshakeRecord.counterparty_p2p_token)} ` +
      `roles_ok=${canonical.roles.ok} ` +
      `local_role=${canonical.roles.ok ? canonical.roles.localRole : 'n/a'} ` +
      `peer_role=${canonical.roles.ok ? canonical.roles.peerRole : 'n/a'}`,
  )
  return {
    hostAiVerifiedDirectHttp: verified,
    hostAiVerifiedDirectIngestUrl: ingestUrl,
    hostAiRouteResolveFailureCode: failCode,
    hostAiRouteResolveFailureReason: failReason,
    inferenceHandshakeTrusted: inferenceTrust.trusted,
    inferenceTrustedUrl: inferenceTrust.normalizedUrl,
    inferenceHandshakeTrustReason: inferenceTrust.reason,
  }
}

function hostAiRouteSnap(input: HostAiTransportDeciderInput): Pick<
  HostAiTransportDeciderResult,
  | 'hostAiVerifiedDirectHttp'
  | 'hostAiRouteResolveFailureCode'
  | 'hostAiRouteResolveFailureReason'
  | 'inferenceHandshakeTrusted'
  | 'inferenceTrustedUrl'
  | 'inferenceHandshakeTrustReason'
> {
  return {
    hostAiVerifiedDirectHttp: input.hostAiVerifiedDirectHttp ?? false,
    hostAiRouteResolveFailureCode: input.hostAiRouteResolveFailureCode ?? null,
    hostAiRouteResolveFailureReason: input.hostAiRouteResolveFailureReason ?? null,
    inferenceHandshakeTrusted: input.inferenceHandshakeTrusted === true,
    inferenceTrustedUrl: input.inferenceTrustedUrl ?? null,
    inferenceHandshakeTrustReason: input.inferenceHandshakeTrustReason ?? null,
  }
}

/**
 * One authoritative policy decision for Host internal AI: discovery row, selector phase, and transport hints.
 */
export function decideInternalInferenceTransport(
  input: HostAiTransportDeciderInput,
): HostAiTransportDeciderResult {
  const {
    handshakeRecord: hr,
    handshakeDerivedRoles: roles,
    featureFlags: f,
    sessionState: ss,
    legacyEndpointInfo: le,
    hostPolicyState: pol,
  } = input
  const relaySig = input.relayHostAiP2pSignaling ?? 'na'

  const mayFb = f.p2pInferenceHttpFallback
  const trust =
    Boolean(hr) &&
    roles.ledgerSandboxToHost &&
    roles.samePrincipal &&
    roles.internalIdentityComplete &&
    roles.peerHostDeviceIdPresent
  const internalSlice = isInternalTrustedSandboxHost(hr, trust, roles)
  const verifiedDirect = input.hostAiVerifiedDirectHttp === true
  const inferenceHandshakeTrusted = input.inferenceHandshakeTrusted === true
  const inferenceTrustedUrl = input.inferenceTrustedUrl ?? null
  /** Internal same-principal ledger rows: legacy HTTP viability follows BEAP-advertised direct HTTP and/or handshake+bearer inference trust, not `canPost` on raw ledger alone. */
  const legacyPostOk = internalSlice
    ? inferenceHandshakeTrusted || verifiedDirect
    : le.mayPostInternalInferenceHttpToIngest
  /** `HTTP_FALLBACK` flag && eligible direct legacy POST per policy slice above. */
  const legacyViable = mayFb && legacyPostOk
  /**
   * Internal Sandbox→Host **direct ledger** (`p2p_endpoint` classify as `direct`), **P2P stack on**: no verified peer ingest
   * and no handshake+LAN inference trust ⇒ block **bogus ledger HTTP** to the wrong BEAP.
   *
   * Do **not** apply this hard `blocked` return when WebRTC Host AI architecture is enabled: the Sandbox must still
   * reach the normal `webrtc_p2p` / `connecting` / `ready` path so `listHostCapabilities` over the data channel
   * can supply `ollama_direct_*` for LAN Ollama discovery — independent of BEAP handshake trust.
   *
   * Exemptions:
   * - **P2P stack off** — fall through to `legacy_http_invalid` / MVP path (nothing can report `webrtc` ready anyway).
   * - **Relay rows** (`p2pEndpointKind !== 'direct'`).
   * - **WebRTC architecture on** — defer to session/DC branches below; legacy POST remains gated by `legacyPostOk` / `legacyViable`.
   *
   * The former `url_not_private_lan` exemption is gone: trust is handshake-bound and no longer
   * produces that reason. LAN deprecated, see Teil B.
   */
  const p2pOn = p2pStackEnabled(f)
  const kind = le.p2pEndpointKind
  const wrtcArch = isWebRtcHostAiArchitectureEnabled(f)
  const trHandshake = input.inferenceHandshakeTrustReason ?? null
  if (
    internalSlice &&
    !inferenceHandshakeTrusted &&
    !verifiedDirect &&
    le.p2pEndpointKind === 'direct' &&
    p2pOn &&
    !(trust && trHandshake === 'peer_host_endpoint_missing') &&
    !wrtcArch
  ) {
    const tr = trHandshake
    const fc = mapTrustReasonToInferenceFailureCode(tr)
    console.log(
      `[HOST_AI_TRANSPORT_BLOCKED] handshake=${String(hr?.handshake_id ?? '')} reason=${tr ?? 'null'} failureCode=${fc} trusted=false`,
    )
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'blocked',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: false,
      failureCode: fc,
      userSafeReason: null,
      reason: tr ?? undefined,
    }
  }

  /**
   * P2P transport may run over relay (signaling URL). `p2pEndpointGateOpen` already encodes that when policy agrees;
   * if `legacyEndpointInfo` is stale, relay + full stack still must not be treated as `P2P_TRANSPORT_BLOCK` (relay only blocks legacy HTTP to `p2p_endpoint`).
   */
  const transportOpen = le.p2pEndpointGateOpen || (p2pOn && kind === 'relay')

  if (f.p2pInferenceVerboseLogs) {
    console.log(
      `${L} transport_decide flags_snapshot p2pInferenceEnabled=${f.p2pInferenceEnabled} p2pWebrtcEnabled=${f.p2pInferenceWebrtcEnabled} p2pSignalingEnabled=${f.p2pInferenceSignalingEnabled} httpFallback=${f.p2pInferenceHttpFallback} capsOverP2p=${f.p2pInferenceCapsOverP2p} requestOverP2p=${f.p2pInferenceRequestOverP2p} p2pOn=${p2pOn} wrtcArch=${wrtcArch} p2pEndpointKind=${kind} mayPostIngest=${le.mayPostInternalInferenceHttpToIngest} legacyHttpFallbackViable=${legacyViable} p2pEndpointGateOpen_le=${le.p2pEndpointGateOpen} transportOpen=${transportOpen} sessionPhase=${ss?.p2pSession?.phase ?? 'null'} dataChannelUp=${ss?.dataChannelUp ?? false}`,
    )
  }

  if (!hr || !trust) {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: false,
      selectorPhase: 'hidden',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: false,
      failureCode: 'TARGET_NOT_TRUSTED',
      userSafeReason: null,
    }
  }

  if (pol?.allowSandboxInference === false) {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'policy_disabled',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: transportOpen,
      failureCode: 'HOST_POLICY_DISABLED',
      userSafeReason: 'Host has disabled remote access for this feature.',
    }
  }

  if (input.operationContext === 'list_targets' && pol && pol.hasActiveModel === false && pol.allowSandboxInference === true) {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'no_model',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: transportOpen,
      failureCode: 'HOST_NO_ACTIVE_LOCAL_LLM',
      userSafeReason: 'Host has no active local model selected.',
    }
  }

  if (kind === 'missing' || kind === 'invalid') {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'p2p_unavailable',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: false,
      failureCode: kind === 'missing' ? 'MISSING_P2P_ENDPOINT' : 'INVALID_P2P_ENDPOINT',
      userSafeReason: 'No valid coordination or Host endpoint in the handshake record.',
    }
  }

  /**
   * Handshake-bound trusted internal Sandbox→Host rows ride the **sealed relay** (whole-response
   * BEAP capsule) regardless of the ledger endpoint kind: `endpointKind=sealed_relay` needs no
   * LAN URL and no WebRTC signaling attestation, so relay rows must not be parked in
   * `connecting`/`p2p_unavailable` waiting for a data channel. A live WebRTC DC (accelerator)
   * still wins via the `dcUp` branch below. LAN/direct conditions extended to sealed_relay —
   * LAN deprecated, see Teil B.
   */
  if (
    internalSlice &&
    inferenceHandshakeTrusted &&
    (kind === 'relay' || kind === 'direct') &&
    !Boolean(ss?.dataChannelUp)
  ) {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'legacy_http_available',
      preferredTransport: 'sealed_relay',
      reason: 'inference_sealed_relay',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: true,
      failureCode: null,
      userSafeReason: null,
    }
  }

  if (kind === 'relay' && p2pOn && relaySig === 'wire_contract_mismatch') {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'p2p_unavailable',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: false,
      failureCode: 'RELAY_WIRE_CONTRACT_MISMATCH',
      userSafeReason:
        relayWireContractRefusal()?.message ??
        'The coordination relay speaks a wire contract version this app does not support. The relay has to be updated.',
    }
  }

  if (kind === 'relay' && p2pOn && relaySig !== 'supported') {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'p2p_unavailable',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: false,
      failureCode: 'RELAY_HOST_AI_P2P_SIGNALING_UNAVAILABLE',
      userSafeReason:
        'This relay does not advertise Host AI P2P signaling. Update the coordination service or confirm the relay URL.',
    }
  }

  /**
   * Direct private-LAN BEAP URL + full WebRTC stack: prefer legacy HTTP for Host AI so we do not
   * start or rely on WebRTC while a reachable direct ingest is advertised (stale-IP follow-up: probe).
   * Internal rows: handshake+bearer inference trust (branch above) and/or BEAP peer-advertised ingest.
   * Non-internal: preserve ledger URL syntax check.
   */
  if (kind === 'direct' && p2pOn && wrtcArch) {
    const preferLanByHandshakeTrust =
      internalSlice &&
      inferenceHandshakeTrusted &&
      Boolean(inferenceTrustedUrl?.trim()) &&
      isPrivateLanHttpBeapUrl(inferenceTrustedUrl)
    if (preferLanByHandshakeTrust) {
      return {
        ...hostAiRouteSnap(input),
        targetDetected: true,
        selectorPhase: 'legacy_http_available',
        preferredTransport: 'sealed_relay',
        reason: 'inference_sealed_relay',
        mayUseLegacyHttpFallback: mayFb,
        legacyHttpFallbackViable: legacyViable,
        p2pTransportEndpointOpen: true,
        failureCode: null,
        userSafeReason: null,
      }
    }
    const preferLanInternal =
      internalSlice &&
      verifiedDirect &&
      Boolean(input.hostAiVerifiedDirectIngestUrl?.trim()) &&
      isPrivateLanHttpBeapUrl(input.hostAiVerifiedDirectIngestUrl)
    const preferLanExternal =
      !internalSlice &&
      le.mayPostInternalInferenceHttpToIngest &&
      isPrivateLanHttpBeapUrl(hr.p2p_endpoint)
    if (preferLanInternal || preferLanExternal) {
      return {
        ...hostAiRouteSnap(input),
        targetDetected: true,
        selectorPhase: 'legacy_http_available',
        preferredTransport: 'sealed_relay',
        reason: 'internal_sealed_relay_preferred',
        mayUseLegacyHttpFallback: mayFb,
        legacyHttpFallbackViable: legacyViable,
        p2pTransportEndpointOpen: true,
        failureCode: null,
        userSafeReason: null,
      }
    }
  }

  /**
   * Internal same-principal Sandbox→Host with a direct BEAP ingest: prefer capability probe over HTTP
   * even when the full WebRTC stack is enabled. Relay-only rows still use WebRTC below.
   */
  const internalPreferDirectHttp =
    Boolean(hr?.same_principal === true) && trust && legacyPostOk && kind === 'direct' && !p2pOn

  if (internalPreferDirectHttp) {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'legacy_http_available',
      preferredTransport: 'sealed_relay',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: true,
      failureCode: null,
      userSafeReason: null,
    }
  }

  if (!p2pOn) {
    // WRDESK_P2P_INFERENCE_ENABLED + WEBRTC: incomplete stack is a P2P config issue, not legacy MVP.
    if (wrtcArch) {
      // Relay URL is signaling; it never supports legacy HTTP POST — do not conflate with MVP / legacy_http_invalid.
      if (kind === 'relay') {
        return {
          ...hostAiRouteSnap(input),
          targetDetected: true,
          selectorPhase: 'connecting',
          preferredTransport: 'webrtc_p2p',
          mayUseLegacyHttpFallback: mayFb,
          legacyHttpFallbackViable: false,
          p2pTransportEndpointOpen: true,
          failureCode: null,
          userSafeReason: null,
        }
      }
      return {
        ...hostAiRouteSnap(input),
        targetDetected: true,
        selectorPhase: 'p2p_unavailable',
        preferredTransport: 'webrtc_p2p',
        mayUseLegacyHttpFallback: mayFb,
        legacyHttpFallbackViable: legacyViable,
        p2pTransportEndpointOpen: false,
        failureCode: 'P2P_STACK_INCOMPLETE',
        userSafeReason: !f.p2pInferenceSignalingEnabled
          ? 'Enable P2P signaling (WRDESK_P2P_INFERENCE_SIGNALING_ENABLED) for WebRTC, or disable WebRTC to use legacy direct HTTP only (with a valid direct BEAP address).'
          : 'P2P transport stack is not fully configured.',
      }
    }
    // Legacy WebRTC-off slice: the model is reachable, but Sandbox→Host inference now rides the
    // sealed relay (whole-response capsule), never plaintext HTTP. Prefer sealed_relay here.
    if (legacyPostOk) {
      return {
        ...hostAiRouteSnap(input),
        targetDetected: true,
        selectorPhase: 'legacy_http_available',
        preferredTransport: 'sealed_relay',
        mayUseLegacyHttpFallback: mayFb,
        legacyHttpFallbackViable: legacyViable,
        p2pTransportEndpointOpen: true,
        failureCode: null,
        userSafeReason: null,
      }
    }
    /** Allow HTTP capability probe to run `resolveSandboxToHostHttpDirectIngest` and surface `HOST_AI_NO_ROUTE` (not `non_direct_endpoint`). */
    const allowUnverifiedDirectHttpProbe =
      internalSlice &&
      kind === 'direct' &&
      le.mayPostInternalInferenceHttpToIngest &&
      !verifiedDirect &&
      !p2pOn
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'legacy_http_invalid',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: false,
      p2pTransportEndpointOpen: allowUnverifiedDirectHttpProbe,
      failureCode: 'MVP_P2P_ENDPOINT_INVALID',
      userSafeReason:
        'Legacy direct HTTP needs a valid direct BEAP address, or enable the full P2P stack. HTTP fallback (WRDESK_P2P_INFERENCE_HTTP_FALLBACK) applies only after P2P is considered.',
    }
  }

  if (!transportOpen) {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'p2p_unavailable',
      preferredTransport: wrtcArch ? 'webrtc_p2p' : 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: false,
      failureCode: 'P2P_TRANSPORT_BLOCK',
      userSafeReason: 'P2P transport cannot be started with the current endpoint configuration.',
    }
  }

  const ph = ss?.p2pSession?.phase
  const dcUp = Boolean(ss?.dataChannelUp)
  const lastErr = ss?.p2pSession?.lastErrorCode
  if (ph === P2pSessionPhase.failed) {
    /**
     * Coordination may return 400 `P2P_SIGNAL_REJECTED` on version skew; relay + WebRTC are still
     * the right route — keep transport "open" so the next `ensure` can retry. Do not treat like
     * missing direct LAN endpoint.
     */
    if (
      lastErr === InternalInferenceErrorCode.P2P_SIGNAL_SCHEMA_REJECTED &&
      p2pOn &&
      wrtcArch &&
      transportOpen
    ) {
      return {
        ...hostAiRouteSnap(input),
        targetDetected: true,
        selectorPhase: 'connecting',
        preferredTransport: 'webrtc_p2p',
        mayUseLegacyHttpFallback: mayFb,
        legacyHttpFallbackViable: legacyViable,
        p2pTransportEndpointOpen: true,
        failureCode: InternalInferenceErrorCode.P2P_SIGNAL_SCHEMA_REJECTED,
        userSafeReason:
          'P2P signaling was rejected by the relay (schema). Align app + coordination versions or wait for a new session; relay/WebRTC still apply.',
      }
    }
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'p2p_unavailable',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: false,
      failureCode: String(lastErr ?? 'P2P_SESSION_FAILED'),
      userSafeReason: null,
    }
  }
  if (dcUp) {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'ready',
      preferredTransport: 'webrtc_p2p',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: true,
      failureCode: null,
      userSafeReason: null,
    }
  }
  /**
   * Same-principal internal Sandbox→Host: relay `p2p_endpoint` is signaling until a data channel exists.
   * Expose P2P transport as open + `connecting` so the sandbox can `ensureHostAiP2pSession` and list can wait
   * for WebRTC/DC; direct BEAP is optional. Only fail here when the P2P session is terminal.
   */
  if (hr?.same_principal === true && trust && kind === 'relay' && !dcUp) {
    if (p2pOn && ph !== P2pSessionPhase.failed) {
      return {
        ...hostAiRouteSnap(input),
        targetDetected: true,
        selectorPhase: 'connecting',
        preferredTransport: 'webrtc_p2p',
        mayUseLegacyHttpFallback: mayFb,
        legacyHttpFallbackViable: legacyViable,
        p2pTransportEndpointOpen: true,
        failureCode: null,
        userSafeReason: null,
      }
    }
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'p2p_unavailable',
      preferredTransport: 'none',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: false,
      failureCode: 'INTERNAL_RELAY_P2P_NOT_READY',
      userSafeReason:
        'Host AI on this internal pair needs a live P2P data channel, or enable the P2P stack. Relay signaling alone cannot run inference until the connection is up.',
    }
  }
  if (ph === P2pSessionPhase.starting || ph === P2pSessionPhase.signaling || ph === P2pSessionPhase.connecting) {
    return {
      ...hostAiRouteSnap(input),
      targetDetected: true,
      selectorPhase: 'connecting',
      preferredTransport: 'webrtc_p2p',
      mayUseLegacyHttpFallback: mayFb,
      legacyHttpFallbackViable: legacyViable,
      p2pTransportEndpointOpen: true,
      failureCode: null,
      userSafeReason: null,
    }
  }

  return {
    ...hostAiRouteSnap(input),
    targetDetected: true,
    selectorPhase: 'connecting',
    preferredTransport: 'webrtc_p2p',
    mayUseLegacyHttpFallback: mayFb,
    legacyHttpFallbackViable: legacyViable,
    p2pTransportEndpointOpen: true,
    failureCode: null,
    userSafeReason: null,
  }
}

/**
 * Build session slice for the decider (call from list / main before decideInternalInferenceTransport).
 */
export function buildSessionStateForHostAiDecider(handshakeId: string): {
  sessionState: HostAiSessionStateInput
} {
  const hid = String(handshakeId ?? '').trim()
  const p2pSession = getSessionState(hid)
  const dataChannelUp = isP2pDataChannelUpForHandshake(hid)
  return {
    sessionState: { handshakeId: hid, p2pSession, dataChannelUp },
  }
}

export function deriveHostAiHandshakeRoles(r: HandshakeRecord): HandshakeDerivedRoles {
  const dr = deriveInternalHostAiPeerRoles(r, getInstanceId().trim())
  const samePrincipal = handshakeSamePrincipal(r)
  const internalComplete = r.internal_coordination_identity_complete === true
  const pairEligible = isHostSandboxPairEligible(r)
  if (!dr.ok) {
    return {
      ledgerSandboxToHost: false,
      samePrincipal,
      internalIdentityComplete: internalComplete,
      peerHostDeviceIdPresent: false,
    }
  }
  return {
    /** Internal Host↔Sandbox row for this instance id (coordination identity), not orchestrator file. */
    ledgerSandboxToHost: pairEligible,
    samePrincipal,
    internalIdentityComplete: internalComplete,
    peerHostDeviceIdPresent: pairEligible && Boolean((dr.peerCoordinationDeviceId ?? '').trim()),
  }
}

export function buildLegacyEndpointInfoForDecider(
  db: unknown,
  p2pEndpoint: string | null | undefined,
  featureFlags: P2pInferenceFlagSnapshot,
): LegacyEndpointInfo {
  const raw = p2pEndpointKind(db as any, p2pEndpoint)
  const kind: LegacyEndpointInfo['p2pEndpointKind'] =
    raw === 'missing' || raw === 'invalid' ? raw : raw === 'relay' ? 'relay' : 'direct'
  return {
    p2pEndpointKind: kind,
    mayPostInternalInferenceHttpToIngest: canPostInternalInferenceHttpToP2pEndpointIngest(
      db as any,
      p2pEndpoint,
    ),
    mvpClassForLog: p2pEndpointMvpClass(db as any, p2pEndpoint),
    p2pEndpointGateOpen: internalInferenceEndpointGateOk(db as any, p2pEndpoint, featureFlags),
  }
}

/**
 * Fills `HostAiTransportDeciderInput` for a ledger row (list targets, HTTP/P2P RPC).
 * Session phase + DC state are current process state; policy fields can be set after a probe.
 */
export function buildHostAiTransportDeciderInput(args: {
  operationContext: HostAiOperationContext
  db: unknown
  handshakeRecord: HandshakeRecord
  featureFlags: P2pInferenceFlagSnapshot
  hostPolicyState?: HostPolicyState | null
  relayHostAiP2pSignaling?: 'supported' | 'missing' | 'na' | 'wire_contract_mismatch'
}): HostAiTransportDeciderInput {
  const hid = String(args.handshakeRecord.handshake_id ?? '').trim()
  const { sessionState } = buildSessionStateForHostAiDecider(hid)
  const relay = args.relayHostAiP2pSignaling ?? 'na'
  const legacyEndpointInfo = buildLegacyEndpointInfoForDecider(
    args.db,
    args.handshakeRecord.p2p_endpoint,
    args.featureFlags,
  )
  const routeFields = computeHostAiRouteFieldsForDecider(
    args.db,
    args.handshakeRecord,
    sessionState,
    relay,
    legacyEndpointInfo,
  )
  return {
    operationContext: args.operationContext,
    handshakeRecord: args.handshakeRecord,
    handshakeDerivedRoles: deriveHostAiHandshakeRoles(args.handshakeRecord),
    featureFlags: args.featureFlags,
    sessionState,
    legacyEndpointInfo,
    hostPolicyState: args.hostPolicyState ?? null,
    relayHostAiP2pSignaling: relay,
    ...routeFields,
  }
}

/**
 * Resolves relay Host AI P2P signaling capability from coordination /health when the row uses a relay endpoint.
 */
export async function buildHostAiTransportDeciderInputAsync(args: {
  operationContext: HostAiOperationContext
  db: unknown
  handshakeRecord: HandshakeRecord
  featureFlags: P2pInferenceFlagSnapshot
  hostPolicyState?: HostPolicyState | null
  relayHostAiP2pSignaling?: 'supported' | 'missing' | 'na' | 'wire_contract_mismatch'
}): Promise<HostAiTransportDeciderInput> {
  if (args.relayHostAiP2pSignaling !== undefined) {
    return buildHostAiTransportDeciderInput(args)
  }
  const le = buildLegacyEndpointInfoForDecider(
    args.db,
    args.handshakeRecord.p2p_endpoint,
    args.featureFlags,
  )
  let sig: 'supported' | 'missing' | 'na' | 'wire_contract_mismatch' = 'na'
  if (le.p2pEndpointKind === 'relay') {
    const { resolveRelayHostAiP2pSignalingForTransportDecider } = await import('../hostAiRelayCapability')
    sig = await resolveRelayHostAiP2pSignalingForTransportDecider(
      args.db,
      args.featureFlags,
      args.handshakeRecord.p2p_endpoint,
    )
  }
  return buildHostAiTransportDeciderInput({ ...args, relayHostAiP2pSignaling: sig })
}

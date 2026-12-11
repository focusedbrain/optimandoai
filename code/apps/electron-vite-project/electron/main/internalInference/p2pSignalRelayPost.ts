/**
 * Outbound Host AI WebRTC signaling: POST /beap/p2p-signal to coordination-service.
 * Wire JSON must stay in sync with `packages/coordination-service/src/p2pSignal.ts`
 * (`tryParseP2pSignalRequest`): same schema_version, required string keys, TTL behavior,
 * and candidate as string (including empty for end-of-trickle) or relay-coerced object.
 */

import { randomUUID } from 'crypto'
import { getAccessToken } from '../../../src/auth/session'
import { getInstanceId } from '../orchestrator/orchestratorModeStore'
import { getHandshakeRecord } from '../handshake/db'
import { normalizeCoordinationUrlForLocalDial } from '../p2p/coordinationUrlLocalDial'
import { getP2PConfig } from '../p2p/p2pConfig'
import { InternalInferenceErrorCode, type InternalInferenceErrorCodeType } from './errors'
import { getP2pInferenceFlags } from './p2pInferenceFlags'
import { redactIdForLog } from './internalInferenceLogRedact'
import { p2pEndpointKind } from './policy'
import { logHostAiSignalSchemaRejected } from './hostAiP2pSignalSchemaRejectLog'
import { recordP2pRelaySignaling429Storm, resetP2pRelaySignalingCircuitForTests } from './p2pSignalRelayCircuit'
import { failHostAiP2pSessionForTerminalSignalingError, getSessionState } from './p2pSession/p2pInferenceSessionManager'
import { P2P_SIGNAL_WIRE_SCHEMA_VERSION } from './p2pSignalWireSchemaVersion'
import { getOutboundQueueAuthRefresh } from '../handshake/outboundQueue'
import {
  coordinationP2pSignal403IsRegistryDrift,
  reregisterInternalHandshakeAfterCoordinationP2pSignal403,
} from '../p2p/relaySync'
import type { HostAiBeapAdOllamaModelWireEntry } from './hostAiBeapAdOllamaModelCount'
import { wireEndpointUrlForHostAiDirectBeapAd } from './hostAiDirectBeapAdWire'
import { isUnifiedServiceRpcRelayEnabled } from './unifiedServiceRpcRelayFlags'
import { getRegisteredHostAiUnifiedRelaySend } from './hostAiUnifiedRelayRegistration'

export { P2P_SIGNAL_WIRE_SCHEMA_VERSION }

async function sendHostAiP2pSignalBodyViaUnifiedRelayWhenEnabled(params: {
  db: unknown
  handshakeId: string
  senderDeviceId: string
  receiverDeviceId: string
  p2pSignalBodyJson: string
}): Promise<
  | null
  | { readonly ok: true; readonly status: 200 | 202 }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }
> {
  if (!isUnifiedServiceRpcRelayEnabled()) {
    return null
  }
  const send = getRegisteredHostAiUnifiedRelaySend()
  if (!send) {
    return null
  }
  return send(params)
}

/** Max 429 retries per signaling message (same body); then offer/answer fatal, ICE non-fatal counter. */
const MAX_429_RETRIES_PER_MESSAGE = 12

const ICE_SEND_FAIL_CONSECUTIVE_FATAL = 10
/** With no successful ICE POST for this long and enough transport failures, escalate (burst alone uses consecutive count). */
const ICE_SEND_FAIL_STREAK_MS = 30_000
const ICE_SEND_FAIL_STREAK_MIN_COUNT = 6

export type OutboundRelayP2pKind = 'offer' | 'answer' | 'ice'

type RelayOutboundSoftState = {
  p2pSessionId: string
  iceConsecutiveFailures: number
  iceFailureStreakStartMs: number | null
  /** Next 429 backoff uses this slot index (0 → 500ms base before cap). */
  signaling429Slot: number
}

const relayOutboundSoftByHandshake = new Map<string, RelayOutboundSoftState>()

const relaySendChainByHandshake = new Map<string, Promise<void>>()

function getRelayOutboundSoft(hid: string, sid: string): RelayOutboundSoftState {
  let s = relayOutboundSoftByHandshake.get(hid)
  if (!s || s.p2pSessionId !== sid) {
    s = {
      p2pSessionId: sid,
      iceConsecutiveFailures: 0,
      iceFailureStreakStartMs: null,
      signaling429Slot: 0,
    }
    relayOutboundSoftByHandshake.set(hid, s)
  }
  return s
}

function reset429SlotOnSuccess(hid: string, sid: string): void {
  const s = relayOutboundSoftByHandshake.get(hid)
  if (s && s.p2pSessionId === sid) {
    s.signaling429Slot = 0
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Exponential backoff for 429: 500ms × 2^n capped at 8s, plus jitter 0–249ms. */
function jittered429BackoffMs(slot: number): number {
  const exp = Math.min(4, Math.max(0, slot))
  const base = Math.min(8000, 500 * 2 ** exp)
  return base + Math.floor(Math.random() * 250)
}

function consume429BackoffDelayMs(hid: string, sid: string): number {
  const s = getRelayOutboundSoft(hid, sid)
  const delay = jittered429BackoffMs(s.signaling429Slot)
  s.signaling429Slot = Math.min(s.signaling429Slot + 1, 8)
  return delay
}

function handleIceSendFailureAfterRetries(hid: string, sid: string, status: number): void {
  const soft = getRelayOutboundSoft(hid, sid)
  soft.iceConsecutiveFailures += 1
  if (soft.iceFailureStreakStartMs == null) {
    soft.iceFailureStreakStartMs = Date.now()
  }
  const n = soft.iceConsecutiveFailures
  const streakAge = Date.now() - soft.iceFailureStreakStartMs
  const timeFatal = n >= ICE_SEND_FAIL_STREAK_MIN_COUNT && streakAge >= ICE_SEND_FAIL_STREAK_MS
  const countFatal = n >= ICE_SEND_FAIL_CONSECUTIVE_FATAL
  console.log(
    `[P2P_SIGNAL_OUT] ice_send_failed_non_fatal status=${status} handshake=${hid} session=${redactIdForLog(sid)} count=${n} streak_ms=${streakAge}`,
  )
  if (countFatal || timeFatal) {
    console.log(
      `[P2P_SIGNAL_OUT] ice_send_failures_escalate handshake=${hid} session=${redactIdForLog(sid)} count=${n} streak_ms=${streakAge}`,
    )
    failHostAiP2pSessionForTerminalSignalingError(hid, InternalInferenceErrorCode.OFFER_SIGNAL_SEND_FAILED)
  }
}

/**
 * Drop per-handshake relay signaling soft state (ICE failure counters, 429 slot) when the ledger
 * session fails or is superseded — avoids attributing retries to a new session id.
 */
export function discardP2pRelayOutboundSoftStateForHandshake(handshakeId: string): void {
  const hid = handshakeId.trim()
  if (!hid) return
  relayOutboundSoftByHandshake.delete(hid)
}

/** @internal Vitest — module state would otherwise leak across cases. */
export function resetP2pSignalRelayOutboundStateForTests(): void {
  relayOutboundSoftByHandshake.clear()
  relaySendChainByHandshake.clear()
  resetP2pRelaySignalingCircuitForTests()
}

async function withRelayOutboundQueue(handshakeId: string, fn: () => Promise<void>): Promise<void> {
  const hid = handshakeId.trim()
  const prev = relaySendChainByHandshake.get(hid) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  relaySendChainByHandshake.set(hid, next)
  try {
    await next
  } finally {
    if (relaySendChainByHandshake.get(hid) === next) {
      relaySendChainByHandshake.delete(hid)
    }
  }
}

function coordinationBaseUrl(db: any): string | null {
  const u = getP2PConfig(db).coordination_url?.trim()
  if (!u) return null
  return normalizeCoordinationUrlForLocalDial(u) || null
}

function parseCoordinationP2pSignalPostError(bodyText: string): string | undefined {
  const t = typeof bodyText === 'string' ? bodyText.trim() : ''
  if (!t) return undefined
  try {
    const o = JSON.parse(t) as Record<string, unknown>
    if (typeof o.reason === 'string' && o.reason.trim()) {
      return o.reason.trim()
    }
    if (typeof o.code === 'string' && o.code.trim()) {
      return o.code.trim()
    }
    if (typeof o.error === 'string' && o.error.trim()) {
      return o.error.trim()
    }
  } catch {
    /* ignore */
  }
  return undefined
}

function jwtExpMsFromBearer(token: string | null | undefined): number | null {
  if (!token?.trim()) return null
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: number }
    return typeof p.exp === 'number' ? p.exp * 1000 : null
  } catch {
    return null
  }
}

/** Non-sensitive realm hint from JWT email claim (domain only). */
function accountEmailDomainHintFromBearer(token: string | null | undefined): string | null {
  if (!token?.trim()) return null
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { email?: string }
    const em = typeof p.email === 'string' ? p.email.trim() : ''
    if (em.includes('@')) return em.split('@')[1]!.toLowerCase()
  } catch {
    /* ignore */
  }
  return null
}

function logHostAiRelayPostFailed(args: {
  status: number
  statusText: string
  bodyText: string
  endpoint: string
  messageType: string
  handshakeId: string
  localDeviceId: string
  peerDeviceId: string
  tokenPresent: boolean
  tokenExpiresAt: number | null
  accountEmailDomain: string | null
  clientKind: 'local_client' | 'holder_client' | 'unknown'
}): void {
  let responseBodyCode: string | null = null
  let responseBodyReason: string | null = null
  try {
    const o = JSON.parse(args.bodyText) as { error?: string; reason?: string; code?: string }
    responseBodyCode =
      (typeof o.error === 'string' && o.error) || (typeof o.code === 'string' && o.code) || null
    if (typeof o.reason === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(o.reason)) {
      responseBodyReason = o.reason
    }
  } catch {
    /* non-JSON body: log length only */
  }
  console.log(
    `[HOST_AI_RELAY_POST_FAILED] ${JSON.stringify({
      status: args.status,
      statusText: args.statusText,
      responseBodyCode,
      responseBodyReason,
      responseBodyLength: args.bodyText ? args.bodyText.length : 0,
      endpoint: args.endpoint,
      messageType: args.messageType,
      handshakeId: args.handshakeId,
      localDeviceId: args.localDeviceId,
      peerDeviceId: args.peerDeviceId,
      accountEmailDomain: args.accountEmailDomain,
      tokenPresent: args.tokenPresent,
      tokenExpiresAt: args.tokenExpiresAt,
      clientKind: args.clientKind,
    })}`,
  )
}

export function shouldSendHostAiP2pSignalViaCoordination(
  db: any,
  p2pEndpoint: string | null | undefined,
): boolean {
  const cfg = getP2PConfig(db)
  if (cfg.use_coordination && cfg.coordination_url?.trim()) return true
  return p2pEndpointKind(db, p2pEndpoint) === 'relay'
}

function signalTypeForKind(kind: OutboundRelayP2pKind): string {
  if (kind === 'offer') return 'p2p_inference_offer'
  if (kind === 'answer') return 'p2p_inference_answer'
  return 'p2p_inference_ice'
}

function buildP2pSignalBody(params: {
  signalType: string
  handshakeId: string
  sessionId: string
  senderDeviceId: string
  receiverDeviceId: string
  sdp?: string
  candidate?: string
}): string {
  const correlationId = randomUUID()
  const o: Record<string, unknown> = {
    schema_version: P2P_SIGNAL_WIRE_SCHEMA_VERSION,
    signal_type: params.signalType,
    handshake_id: params.handshakeId,
    correlation_id: correlationId,
    session_id: params.sessionId,
    sender_device_id: params.senderDeviceId,
    receiver_device_id: params.receiverDeviceId,
    created_at: new Date(Date.now()).toISOString(),
    expires_at: new Date(Date.now() + 120_000).toISOString(),
  }
  if (params.sdp != null && params.sdp.length > 0) o.sdp = params.sdp
  if (params.candidate != null && typeof params.candidate === 'string') {
    o.candidate = params.candidate
  }
  return JSON.stringify(o)
}

/**
 * Wire + relay body metadata when schema is rejected (400). **Only** when
 * `WRDESK_P2P_INFERENCE_VERBOSE_LOGS=1` — metadata only (keys, sizes, error codes; no SDP/ICE values); use `console.debug`.
 */
function logP2pSignalSchemaDebug(payloadJson: string, responseBody: string, kind: OutboundRelayP2pKind): void {
  const f = getP2pInferenceFlags()
  if (!f.p2pInferenceVerboseLogs) {
    return
  }
  const candidateMeta = (p: Record<string, unknown>) => {
    const cand = p.candidate ?? p.candidateString
    return JSON.stringify({
      candidate_len: typeof cand === 'string' ? cand.length : null,
      sdpMid: p.sdpMid,
      sdpMLineIndex: p.sdpMLineIndex,
      has_username_fragment: typeof p.usernameFragment === 'string' && p.usernameFragment.length > 0,
    })
  }
  let payloadMeta: Record<string, unknown> = { bytes: payloadJson.length, parse_failed: true }
  let candidateExtra = ''
  try {
    const o = JSON.parse(payloadJson) as Record<string, unknown>
    payloadMeta = {
      bytes: payloadJson.length,
      keys: Object.keys(o).sort(),
      signal_type: typeof o.signal_type === 'string' ? o.signal_type : null,
      schema_version: o.schema_version ?? null,
      sdp_len: typeof o.sdp === 'string' ? o.sdp.length : null,
    }
    if (kind === 'ice') {
      const c = o.candidate
      if (typeof c === 'string') {
        try {
          candidateExtra = ` candidate_object=${candidateMeta(JSON.parse(c) as Record<string, unknown>)}`
        } catch {
          candidateExtra = ` candidate_raw_len=${c.length}`
        }
      } else if (c && typeof c === 'object') {
        candidateExtra = ` candidate_object=${candidateMeta(c as Record<string, unknown>)}`
      }
    }
  } catch {
    /* keep parse_failed payload meta */
  }
  let responseMeta: Record<string, unknown> = { bytes: responseBody.length }
  try {
    const r = JSON.parse(responseBody) as Record<string, unknown>
    if (r && typeof r === 'object') {
      for (const k of ['error', 'code', 'reason', 'field']) {
        if (typeof r[k] === 'string') responseMeta[k] = (r[k] as string).slice(0, 120)
      }
    }
  } catch {
    responseMeta = { bytes: responseBody.length, parse_failed: true }
  }
  const line = `[P2P_SIGNAL_SCHEMA_DEBUG] payload_sent=${JSON.stringify(JSON.stringify(payloadMeta))}${candidateExtra} response_body=${JSON.stringify(JSON.stringify(responseMeta))}`
  console.debug(line)
}

/**
 * Session-fatal errors for offer/answer on any non-success, and for ICE only on auth/route/schema.
 * ICE transport errors (429/5xx/etc.) return null → non-fatal counter path.
 */
function mapSignalingHttpToTerminalCode(
  kind: OutboundRelayP2pKind,
  status: number,
  bodySnippet: string,
): InternalInferenceErrorCodeType | null {
  if (status === 202) return null
  if (status === 401 || status === 403) return InternalInferenceErrorCode.P2P_SIGNAL_AUTH_OR_ROUTE_FAILED
  if (status === 404 || status === 405) return InternalInferenceErrorCode.RELAY_MISSING_P2P_SIGNAL_ROUTE
  if (status === 400) {
    if (/P2P_SIGNAL_REJECTED|schema|field_required|forbidden_field/i.test(bodySnippet)) {
      return InternalInferenceErrorCode.P2P_SIGNAL_SCHEMA_REJECTED
    }
    return InternalInferenceErrorCode.P2P_SIGNAL_SCHEMA_REJECTED
  }
  if (kind === 'ice') {
    return null
  }
  if (status >= 500) return InternalInferenceErrorCode.OFFER_SIGNAL_SEND_FAILED
  return InternalInferenceErrorCode.OFFER_SIGNAL_SEND_FAILED
}

/** @internal Vitest: substitute HTTP POST (mutable object; not a live binding export). */
export const p2pSignalRelayPostTestHooks: {
  post:
    | ((
        coordinationUrl: string,
        bearer: string,
        body: string,
      ) => Promise<{ status: number; bodyText: string }>)
    | null
  max429Retries: number | null
} = { post: null, max429Retries: null }

async function postP2pSignalToCoordination(
  coordinationUrl: string,
  bearer: string,
  body: string,
): Promise<{ status: number; bodyText: string }> {
  const url = `${coordinationUrl.replace(/\/$/, '')}/beap/p2p-signal`
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearer}`,
    },
    body,
  })
  const bodyText = await r.text().catch(() => '')
  return { status: r.status, bodyText }
}

/**
 * One bounded auth refresh + single retry when coordination returns 401/403 (matches outbound queue refresh).
 */
async function postP2pSignalToCoordinationWithOptionalAuthRetry(
  coordinationUrl: string,
  bearer: string,
  body: string,
): Promise<{ status: number; bodyText: string }> {
  if (p2pSignalRelayPostTestHooks.post) {
    return p2pSignalRelayPostTestHooks.post(coordinationUrl, bearer, body)
  }
  let res = await postP2pSignalToCoordination(coordinationUrl, bearer, body)
  if (res.status === 401 || res.status === 403) {
    const refresh = getOutboundQueueAuthRefresh()
    if (refresh) {
      try {
        await refresh()
      } catch {
        /* keep res */
      }
      const tok2 = getAccessToken()
      if (tok2?.trim()) {
        res = await postP2pSignalToCoordination(coordinationUrl, tok2.trim(), body)
      }
    }
  }
  return res
}

/**
 * Sends offer / answer / ICE to coordination.
 * ICE: `iceEnd` skips POST; `iceCandidateJson === ''` sends `candidate: ""` (end-of-trickle envelope).
 * ICE transport errors are non-fatal until streak thresholds; offer/answer remain session-fatal.
 * HTTP 429: exponential backoff and retry same message before failing (offer/answer) or counting ICE failure.
 */
export async function sendHostAiP2pSignalOutbound(params: {
  db: any
  handshakeId: string
  p2pSessionId: string
  kind: OutboundRelayP2pKind
  sdp?: string
  iceCandidateJson?: string
  iceEnd?: boolean
}): Promise<void> {
  const hid = params.handshakeId.trim()
  const sid = params.p2pSessionId.trim()
  if (!hid || !sid) return

  if (params.kind === 'ice' && params.iceEnd) {
    return
  }
  if (params.kind === 'ice') {
    const j = params.iceCandidateJson
    if (j === undefined || j === null) return
    if (j.length > 0 && j.trim() === '') return
  }
  if ((params.kind === 'offer' || params.kind === 'answer') && (!params.sdp || !params.sdp.trim())) {
    return
  }

  const stEarly = getSessionState(hid)
  if (
    !stEarly ||
    stEarly.phase === 'failed' ||
    !stEarly.sessionId ||
    stEarly.sessionId.trim() !== sid
  ) {
    const cur = stEarly?.sessionId ? redactIdForLog(stEarly.sessionId.trim()) : 'none'
    console.log(
      `[P2P_SIGNAL_OUT] dropped_stale_send session=${redactIdForLog(sid)} current_session=${cur} handshake=${hid} kind=${params.kind} phase=${stEarly?.phase ?? 'no_ledger'}`,
    )
    return
  }

  const record = getHandshakeRecord(params.db, hid)
  const p2pEp = record?.p2p_endpoint
  if (!shouldSendHostAiP2pSignalViaCoordination(params.db, p2pEp)) {
    return
  }

  await withRelayOutboundQueue(hid, async () => {
    const stQ = getSessionState(hid)
    if (
      !stQ ||
      stQ.phase === 'failed' ||
      !stQ.sessionId ||
      stQ.sessionId.trim() !== sid
    ) {
      const cur = stQ?.sessionId ? redactIdForLog(stQ.sessionId.trim()) : 'none'
      console.log(
        `[P2P_SIGNAL_OUT] dropped_stale_send session=${redactIdForLog(sid)} current_session=${cur} handshake=${hid} kind=${params.kind} phase=${stQ?.phase ?? 'no_ledger'} reason=queue_race`,
      )
      return
    }

    const base = coordinationBaseUrl(params.db)
    if (!base) {
      console.log(`[P2P_SIGNAL_OUT] failed status=0 type=${params.kind} code=no_coordination_url handshake=${hid}`)
      failHostAiP2pSessionForTerminalSignalingError(hid, InternalInferenceErrorCode.RELAY_UNREACHABLE)
      return
    }

    const st = getSessionState(hid)
    const sender = st?.boundLocalDeviceId?.trim() ?? ''
    const receiver = st?.boundPeerDeviceId?.trim() ?? ''
    if (!sender || !receiver) {
      console.log(
        `[P2P_SIGNAL_OUT] failed status=0 type=${params.kind} code=no_bound_device_ids handshake=${hid} session=${redactIdForLog(sid)}`,
      )
      failHostAiP2pSessionForTerminalSignalingError(hid, InternalInferenceErrorCode.MALFORMED_SERVICE_MESSAGE)
      return
    }

    const signalType = signalTypeForKind(params.kind)
    const body = buildP2pSignalBody({
      signalType,
      handshakeId: hid,
      sessionId: sid,
      senderDeviceId: sender,
      receiverDeviceId: receiver,
      sdp: params.kind !== 'ice' ? params.sdp : undefined,
      candidate: params.kind === 'ice' ? params.iceCandidateJson : undefined,
    })

    const token = getAccessToken()
    if (!token?.trim()) {
      console.log(
        `[P2P_SIGNAL_OUT] failed status=401 type=${params.kind} code=no_bearer handshake=${hid} session=${redactIdForLog(sid)}`,
      )
      failHostAiP2pSessionForTerminalSignalingError(hid, InternalInferenceErrorCode.P2P_SIGNAL_AUTH_OR_ROUTE_FAILED)
      return
    }

    console.log(
      `[P2P_SIGNAL_OUT] sending type=${params.kind} handshake=${hid} session=${redactIdForLog(sid)} target_device=${receiver} bytes=${Buffer.byteLength(body, 'utf8')}`,
    )

    const unifiedOut = await sendHostAiP2pSignalBodyViaUnifiedRelayWhenEnabled({
      db: params.db,
      handshakeId: hid,
      senderDeviceId: sender,
      receiverDeviceId: receiver,
      p2pSignalBodyJson: body,
    })
    if (unifiedOut !== null) {
      if (unifiedOut.ok) {
        reset429SlotOnSuccess(hid, sid)
        if (params.kind === 'ice') {
          const soft = getRelayOutboundSoft(hid, sid)
          soft.iceConsecutiveFailures = 0
          soft.iceFailureStreakStartMs = null
        }
        console.log(
          `[P2P_SIGNAL_OUT] accepted status=${unifiedOut.status} type=${params.kind} path=unified_relay handshake=${hid} session=${redactIdForLog(sid)}`,
        )
        if (params.kind === 'offer' || params.kind === 'answer' || params.kind === 'ice') {
          const okKind = params.kind === 'ice' ? 'ice' : params.kind
          console.log(
            `[P2P_SIGNAL_SEND] type=${okKind} ok=true path=unified_relay handshake=${hid} session=${redactIdForLog(sid)}`,
          )
        }
        return
      }
      console.log(
        `[P2P_SIGNAL_OUT] failed status=${unifiedOut.status} type=${params.kind} code=${unifiedOut.code} path=unified_relay handshake=${hid} session=${redactIdForLog(sid)}`,
      )
      if (params.kind === 'offer' || params.kind === 'answer') {
        failHostAiP2pSessionForTerminalSignalingError(
          hid,
          InternalInferenceErrorCode.RELAY_UNREACHABLE,
        )
      }
      return
    }

    const postFn = p2pSignalRelayPostTestHooks.post ?? postP2pSignalToCoordinationWithOptionalAuthRetry
    const max429 = p2pSignalRelayPostTestHooks.max429Retries ?? MAX_429_RETRIES_PER_MESSAGE

    let lastStatus = 0
    let lastBody = ''
    let attempt429 = 0

    try {
      while (true) {
        const res = await postFn(base, token.trim(), body)
        lastStatus = res.status
        lastBody = res.bodyText

        if (res.status === 200) {
          reset429SlotOnSuccess(hid, sid)
          if (params.kind === 'ice') {
            const soft = getRelayOutboundSoft(hid, sid)
            soft.iceConsecutiveFailures = 0
            soft.iceFailureStreakStartMs = null
          }
          console.log(
            `[P2P_SIGNAL_OUT] accepted status=200 type=${params.kind} handshake=${hid} session=${redactIdForLog(sid)}`,
          )
          if (params.kind === 'offer' || params.kind === 'answer' || params.kind === 'ice') {
            const okKind = params.kind === 'ice' ? 'ice' : params.kind
            console.log(
              `[P2P_SIGNAL_SEND] type=${okKind} ok=true handshake=${hid} session=${redactIdForLog(sid)}`,
            )
          }
          return
        }
        if (res.status === 202) {
          reset429SlotOnSuccess(hid, sid)
          console.log(
            `[P2P_SIGNAL_OUT] recipient_offline status=202 type=${params.kind} handshake=${hid} session=${redactIdForLog(sid)}`,
          )
          return
        }
        if (res.status === 429) {
          attempt429 += 1
          if (attempt429 > max429) {
            break
          }
          const delayMs = consume429BackoffDelayMs(hid, sid)
          console.log(
            `[P2P_SIGNAL_OUT] rate_limit_backoff type=${params.kind} handshake=${hid} session=${redactIdForLog(sid)} attempt=${attempt429} sleep_ms=${delayMs}`,
          )
          await sleep(delayMs)
          continue
        }

        const terminalEarly = mapSignalingHttpToTerminalCode(params.kind, res.status, res.bodyText)
        const codeLog = terminalEarly ?? 'non_fatal_ice_transport'
        if (res.status === 400 && terminalEarly === InternalInferenceErrorCode.P2P_SIGNAL_SCHEMA_REJECTED) {
          logP2pSignalSchemaDebug(body, res.bodyText, params.kind)
          let peer = ''
          try {
            const o = JSON.parse(body) as { receiver_device_id?: string; sender_device_id?: string }
            const r = (o.receiver_device_id ?? '').trim()
            const s = (o.sender_device_id ?? '').trim()
            const loc = getInstanceId().trim()
            peer = r && r !== loc ? r : s && s !== loc ? s : r || s || 'unknown'
          } catch {
            peer = 'unknown'
          }
          logHostAiSignalSchemaRejected({
            handshake_id: hid,
            local_device_id: getInstanceId().trim(),
            peer_device_id: peer,
            source: 'p2p_signal_coordination_post',
            request_body_json: body,
            response_body_text: res.bodyText,
            kind: params.kind === 'offer' ? 'offer' : params.kind === 'answer' ? 'answer' : 'ice',
          })
        }
        console.log(
          `[P2P_SIGNAL_OUT] failed status=${res.status} type=${params.kind} code=${codeLog} handshake=${hid} session=${redactIdForLog(sid)}`,
        )
        if (terminalEarly) {
          failHostAiP2pSessionForTerminalSignalingError(hid, terminalEarly)
          return
        }
        if (params.kind === 'ice') {
          handleIceSendFailureAfterRetries(hid, sid, res.status)
        } else {
          failHostAiP2pSessionForTerminalSignalingError(hid, InternalInferenceErrorCode.OFFER_SIGNAL_SEND_FAILED)
        }
        return
      }

      const offerOrAnswer = params.kind === 'offer' || params.kind === 'answer'
      if (offerOrAnswer && lastStatus === 429 && attempt429 > max429) {
        recordP2pRelaySignaling429Storm()
      }

      const terminalAfter429 = mapSignalingHttpToTerminalCode(params.kind, lastStatus, lastBody)
      const code429 = terminalAfter429 ?? 'non_fatal_ice_transport'
      console.log(
        `[P2P_SIGNAL_OUT] failed status=${lastStatus} type=${params.kind} code=${code429} handshake=${hid} session=${redactIdForLog(sid)} after_429_retries=${attempt429}`,
      )
      if (terminalAfter429) {
        failHostAiP2pSessionForTerminalSignalingError(hid, terminalAfter429)
        return
      }
      if (params.kind === 'ice') {
        handleIceSendFailureAfterRetries(hid, sid, lastStatus)
      } else {
        failHostAiP2pSessionForTerminalSignalingError(hid, InternalInferenceErrorCode.OFFER_SIGNAL_SEND_FAILED)
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.log(
        `[P2P_SIGNAL_OUT] failed status=0 type=${params.kind} code=relay_unreachable handshake=${hid} session=${redactIdForLog(sid)} err=${JSON.stringify(msg.slice(0, 200))}`,
      )
      if (params.kind === 'ice') {
        handleIceSendFailureAfterRetries(hid, sid, 0)
      } else {
        failHostAiP2pSessionForTerminalSignalingError(hid, InternalInferenceErrorCode.RELAY_UNREACHABLE)
      }
    }
  })
}

/** Must stay within coordination-service `tryParseP2pSignalRequest` TTL for `p2p_host_ai_direct_beap_ad` (60s–600s). */
const HOST_AI_BEAP_AD_TTL_MS = 300_000

/**
 * Nested in `host_ai_route.capabilities` on relay BEAP ads — Sandbox merges into selector (no transport change).
 * WIRE-FREEZE: this type name and every field name below are serialized verbatim into the BEAP ad
 * body (see `buildHostAiDirectBeapAdSignalBody`). Do not rename as part of the Ollama→llama.cpp
 * internal-naming cleanup — only the *values* changed (`provider: 'llamacpp'`); the wire shape is frozen.
 */
export type HostAiBeapAdSignalOllamaCapabilities = {
  provider: 'llamacpp' | 'ollama'
  models_count: number
  available: boolean
  models: HostAiBeapAdOllamaModelWireEntry[]
  active_model_id: string | null
  active_model_name: string | null
  model_source: string
  /** Host Ollama runs one loaded model at a time for remote inference (VRAM). */
  max_concurrent_local_models: 1
  /** Host-local GPU can offload the active model (Host probe at BEAP ad publish time). */
  gpu_inference_available?: boolean
}

export function buildHostAiDirectBeapAdSignalBody(params: {
  handshakeId: string
  sessionId: string
  senderDeviceId: string
  receiverDeviceId: string
  /** Retired direct-LAN ingest URL — wire uses sealed-relay placeholder when absent (relay requires field). */
  endpointUrl?: string | null
  adSeq: number
  ollamaCapabilities: HostAiBeapAdSignalOllamaCapabilities
  publisherIdentity?: {
    wrdesk_user_id?: string
    iss?: string
    sub?: string
  }
}): string {
  const correlationId = randomUUID()
  const t0 = Date.now()
  const createdAt = new Date(t0).toISOString()
  const expiresAt = new Date(t0 + HOST_AI_BEAP_AD_TTL_MS).toISOString()
  const caps = params.ollamaCapabilities
  const pub = params.publisherIdentity ?? {}
  const pubW = (pub.wrdesk_user_id ?? '').trim()
  const pubIss = (pub.iss ?? '').trim()
  const pubSub = (pub.sub ?? '').trim()
  return JSON.stringify({
    schema_version: P2P_SIGNAL_WIRE_SCHEMA_VERSION,
    signal_type: 'p2p_host_ai_direct_beap_ad',
    handshake_id: params.handshakeId,
    correlation_id: correlationId,
    session_id: params.sessionId,
    sender_device_id: params.senderDeviceId,
    receiver_device_id: params.receiverDeviceId,
    created_at: createdAt,
    expires_at: expiresAt,
    ad_seq: params.adSeq,
    owner_role: 'host',
    endpoint_url: wireEndpointUrlForHostAiDirectBeapAd(params.endpointUrl),
    host_ai_route: {
      type: 'host_ai.route_advertisement',
      version: 1,
      handshake_id: params.handshakeId,
      from_device_id: params.senderDeviceId,
      from_role: 'host' as const,
      to_device_id: params.receiverDeviceId,
      routes: [
        { kind: 'sealed_relay' as const, available: true },
        { kind: 'webrtc' as const, available: true },
      ],
      capabilities: caps,
      ...(pubW ? { publisher_wrdesk_user_id: pubW } : {}),
      ...(pubIss ? { publisher_iss: pubIss } : {}),
      ...(pubSub ? { publisher_sub: pubSub } : {}),
    },
  })
}

export async function postHostAiDirectBeapAdToCoordination(params: {
  db: any
  handshakeId: string
  /** Retired direct-LAN ingest URL — omit for sealed-relay capability-only ads. */
  endpointUrl?: string | null
  senderDeviceId: string
  receiverDeviceId: string
  adSeq: number
  ollamaCapabilities: HostAiBeapAdSignalOllamaCapabilities
  publisherIdentity?: {
    wrdesk_user_id?: string
    iss?: string
    sub?: string
  }
}): Promise<{ ok: boolean; status: number; bodyText?: string }> {
  const base = coordinationBaseUrl(params.db)
  if (!base) {
    return { ok: false, status: 0, bodyText: '' }
  }
  const token = getAccessToken()
  if (!token?.trim()) {
    return { ok: false, status: 401, bodyText: '' }
  }
  const hid = params.handshakeId.trim()
  const sessionId = `host_ai_beap_ad:${hid}:${params.adSeq}`
  const body = buildHostAiDirectBeapAdSignalBody({
    handshakeId: hid,
    sessionId,
    senderDeviceId: params.senderDeviceId.trim(),
    receiverDeviceId: params.receiverDeviceId.trim(),
    endpointUrl: params.endpointUrl?.trim() || undefined,
    adSeq: params.adSeq,
    ollamaCapabilities: params.ollamaCapabilities,
    publisherIdentity: params.publisherIdentity,
  })
  const unifiedOut = await sendHostAiP2pSignalBodyViaUnifiedRelayWhenEnabled({
    db: params.db,
    handshakeId: hid,
    senderDeviceId: params.senderDeviceId.trim(),
    receiverDeviceId: params.receiverDeviceId.trim(),
    p2pSignalBodyJson: body,
  })
  if (unifiedOut !== null) {
    return {
      ok: unifiedOut.ok,
      status: unifiedOut.ok ? unifiedOut.status : unifiedOut.status,
      bodyText: unifiedOut.ok ? '' : unifiedOut.message,
    }
  }
  const postFn = p2pSignalRelayPostTestHooks.post ?? postP2pSignalToCoordinationWithOptionalAuthRetry
  const endpoint = `${base.replace(/\/$/, '')}/beap/p2p-signal`
  const messageType = 'p2p_host_ai_direct_beap_ad'
  const localDev = getInstanceId().trim()
  const peerDev = params.receiverDeviceId.trim()

  const finalizeFailureLog = (res: { status: number; bodyText: string }) => {
    const tok = getAccessToken()
    logHostAiRelayPostFailed({
      status: res.status,
      statusText: '',
      bodyText: res.bodyText,
      endpoint,
      messageType,
      handshakeId: hid,
      localDeviceId: localDev,
      peerDeviceId: peerDev,
      tokenPresent: Boolean(tok?.trim()),
      tokenExpiresAt: jwtExpMsFromBearer(tok),
      accountEmailDomain: accountEmailDomainHintFromBearer(tok),
      clientKind: 'unknown',
    })
  }

  try {
    let res = await postFn(base, token.trim(), body)
    if (res.status === 400) {
      let peer = ''
      try {
        const o = JSON.parse(body) as { receiver_device_id?: string; sender_device_id?: string }
        peer = (o.receiver_device_id ?? o.sender_device_id ?? '').trim() || 'unknown'
      } catch {
        peer = 'unknown'
      }
      logHostAiSignalSchemaRejected({
        handshake_id: hid,
        local_device_id: getInstanceId().trim(),
        peer_device_id: peer,
        source: 'p2p_signal_coordination_post',
        request_body_json: body,
        response_body_text: res.bodyText,
        kind: 'host_ai_direct_beap_ad',
      })
    }

    const isOk = (r: { status: number }) => r.status === 200 || r.status === 202
    if (!isOk(res) && res.status === 403 && coordinationP2pSignal403IsRegistryDrift(res.bodyText)) {
      const rereg = await reregisterInternalHandshakeAfterCoordinationP2pSignal403(params.db, hid)
      if (rereg.ok) {
        const tok2 = getAccessToken()
        if (tok2?.trim()) {
          res = await postFn(base, tok2.trim(), body)
        }
      }
    }

    if (!isOk(res)) {
      finalizeFailureLog(res)
    }
    return { ok: isOk(res), status: res.status, bodyText: res.bodyText }
  } catch {
    const res = { status: 0, bodyText: '' }
    finalizeFailureLog(res)
    return { ok: false, status: 0, bodyText: '' }
  }
}

/** Within coordination `p2p_host_ai_direct_beap_ad_request` max TTL (120s); extra margin vs clock skew. */
const HOST_AI_DIRECT_BEAP_AD_REQUEST_TTL_MS = 90_000

export function buildHostAiDirectBeapAdRequestBody(params: {
  handshakeId: string
  sessionId: string
  senderDeviceId: string
  receiverDeviceId: string
}): string {
  const correlationId = randomUUID()
  const t0 = Date.now()
  const createdAt = new Date(t0).toISOString()
  const expiresAt = new Date(t0 + HOST_AI_DIRECT_BEAP_AD_REQUEST_TTL_MS).toISOString()
  return JSON.stringify({
    schema_version: P2P_SIGNAL_WIRE_SCHEMA_VERSION,
    signal_type: 'p2p_host_ai_direct_beap_ad_request',
    handshake_id: params.handshakeId,
    correlation_id: correlationId,
    session_id: params.sessionId,
    sender_device_id: params.senderDeviceId,
    receiver_device_id: params.receiverDeviceId,
    created_at: createdAt,
    expires_at: expiresAt,
    owner_role: 'sandbox',
  })
}

/** Sandbox → Host: coordination POST asks paired Host to republish LAN BEAP advertisement. */
export async function postHostAiDirectBeapAdRequestToCoordination(params: {
  db: any
  handshakeId: string
  senderDeviceId: string
  receiverDeviceId: string
}): Promise<{
  ok: boolean
  status: number
  bodyText: string
  errorBodyCode?: string
}> {
  const base = coordinationBaseUrl(params.db)
  if (!base) {
    return { ok: false, status: 0, bodyText: '' }
  }
  const token = getAccessToken()
  if (!token?.trim()) {
    return { ok: false, status: 401, bodyText: '' }
  }
  const hid = params.handshakeId.trim()
  const sessionId = `host_ai_beap_ad_req:${hid}:${randomUUID()}`
  const body = buildHostAiDirectBeapAdRequestBody({
    handshakeId: hid,
    sessionId,
    senderDeviceId: params.senderDeviceId.trim(),
    receiverDeviceId: params.receiverDeviceId.trim(),
  })
  const unifiedOut = await sendHostAiP2pSignalBodyViaUnifiedRelayWhenEnabled({
    db: params.db,
    handshakeId: hid,
    senderDeviceId: params.senderDeviceId.trim(),
    receiverDeviceId: params.receiverDeviceId.trim(),
    p2pSignalBodyJson: body,
  })
  if (unifiedOut !== null) {
    return {
      ok: unifiedOut.ok,
      status: unifiedOut.ok ? unifiedOut.status : unifiedOut.status,
      bodyText: unifiedOut.ok ? '' : unifiedOut.message,
      errorBodyCode: undefined,
    }
  }
  const postFn = p2pSignalRelayPostTestHooks.post ?? postP2pSignalToCoordinationWithOptionalAuthRetry
  try {
    const res = await postFn(base, token.trim(), body)
    const errCode = res.status === 400 ? parseCoordinationP2pSignalPostError(res.bodyText) : undefined
    return {
      ok: res.status === 200 || res.status === 202,
      status: res.status,
      bodyText: res.bodyText,
      errorBodyCode: errCode,
    }
  } catch {
    return { ok: false, status: 0, bodyText: '' }
  }
}

/**
 * Host-only: policy, concurrency, Ollama for internal Sandbox inference (no cloud, no relay).
 */

import { InboxLlmTimeoutError } from '../email/inboxLlmChat'
import * as internalHostOllama from '../llm/internalHostInferenceLocal'
import type { InternalHostInferenceMessage } from '../llm/internalHostInferenceLocal'
import { localLlmManager } from '../llm/local-llm-manager'
import { canonicalLocalModelName, localModelIdsMatch } from '../llm/localModelIdentity'
import { InternalInferenceErrorCode } from './errors'
import { getHandshakeDbForInternalInference } from './dbAccess'
import { tryAcquireHostInferenceSlot } from './hostInferenceConcurrency'
import { getHostInternalInferencePolicy } from './hostInferencePolicyStore'
import { resolveHostAiRemoteInferencePolicyBestEffort } from './hostAiRemoteInferencePolicyResolve'
import type {
  InternalInferenceErrorWire,
  InternalInferenceResultWire,
} from './types'
import { INTERNAL_INFERENCE_SCHEMA_VERSION } from './types'

function retryableForCode(code: string): boolean {
  return (
    code === InternalInferenceErrorCode.PROVIDER_BUSY ||
    code === InternalInferenceErrorCode.PROVIDER_TIMEOUT ||
    code === InternalInferenceErrorCode.OLLAMA_UNAVAILABLE ||
    // Backend starting/restarting is retryable, same as the retired Ollama code above.
    code === InternalInferenceErrorCode.LOCAL_LLM_UNAVAILABLE
  )
}

export function buildHostInferenceErrorWire(
  r: {
    requestId: string
    handshakeId: string
    hostDeviceId: string
    peerDeviceId: string
  },
  code: string,
  message: string,
  tStart: number,
): InternalInferenceErrorWire {
  return {
    type: 'internal_inference_error',
    schema_version: INTERNAL_INFERENCE_SCHEMA_VERSION,
    request_id: r.requestId,
    handshake_id: r.handshakeId,
    sender_device_id: r.hostDeviceId,
    target_device_id: r.peerDeviceId,
    transport_policy: 'direct_only',
    created_at: new Date().toISOString(),
    code,
    message,
    retryable: retryableForCode(code),
    duration_ms: Date.now() - tStart,
  }
}

function mapLocalLlmError(e: unknown): { code: string; message: string } {
  const c = (e as { code?: string })?.code
  if (
    c === 'MODEL_UNAVAILABLE' ||
    c === 'OLLAMA_UNAVAILABLE' ||
    c === 'LOCAL_LLM_UNAVAILABLE' ||
    c === 'HOST_NO_ACTIVE_LOCAL_LLM' ||
    c === 'PAYLOAD_TOO_LARGE'
  ) {
    return { code: c, message: c }
  }
  if (
    e instanceof InboxLlmTimeoutError ||
    (e && typeof e === 'object' && (e as Error).name === 'InboxLlmTimeoutError')
  ) {
    return { code: InternalInferenceErrorCode.PROVIDER_TIMEOUT, message: 'timeout' }
  }
  if (c === 'INTERNAL_INFERENCE_FAILED') {
    return { code: InternalInferenceErrorCode.INTERNAL_INFERENCE_FAILED, message: 'inference failed' }
  }
  return { code: InternalInferenceErrorCode.INTERNAL_INFERENCE_FAILED, message: 'inference failed' }
}

export interface HostInferenceContext {
  handshakeId: string
  requestId: string
  modelRequested: string | undefined
  messages: InternalHostInferenceMessage[]
  options: { temperature?: number; max_tokens?: number } | undefined
  peerDeviceId: string
  hostDeviceId: string
}

/**
 * Returns result or error wire for direct POST to Sandbox (never includes log-only fields).
 */
export async function runHostInternalInference(
  ctx: HostInferenceContext,
): Promise<{
  wire: InternalInferenceResultWire | InternalInferenceErrorWire
  log: {
    model?: string
    prompt_bytes: number
    message_count: number
    duration_ms: number
    error_code?: string
  }
}> {
  const policy = getHostInternalInferencePolicy()
  const dbExec = await getHandshakeDbForInternalInference()
  const policyRes = resolveHostAiRemoteInferencePolicyBestEffort(dbExec)
  const t0 = Date.now()
  const promptStr = JSON.stringify(ctx.messages)
  const promptBytes = Buffer.byteLength(promptStr, 'utf8')
  const messageCount = ctx.messages.length

  const baseLog = { prompt_bytes: promptBytes, message_count: messageCount }
  console.log(
    `[AI_HOST_EXEC_BEGIN] ${JSON.stringify({
      handshakeId: ctx.handshakeId,
      modelId: ctx.modelRequested?.trim() || null,
      provider: 'ollama',
      routeKind: 'host_internal',
    })}`,
  )

  if (!policyRes.allowRemoteInference) {
    return {
      wire: buildHostInferenceErrorWire(
        {
          requestId: ctx.requestId,
          handshakeId: ctx.handshakeId,
          hostDeviceId: ctx.hostDeviceId,
          peerDeviceId: ctx.peerDeviceId,
        },
        InternalInferenceErrorCode.HOST_INFERENCE_DISABLED,
        'disabled',
        t0,
      ),
      log: { ...baseLog, duration_ms: Date.now() - t0, error_code: InternalInferenceErrorCode.HOST_INFERENCE_DISABLED },
    }
  }

  /**
   * Sandbox may spell the Host model as full GGUF path, filename, or canonical name — resolve via
   * alias set against the loaded model instead of strict string equality (fixes MODEL_UNAVAILABLE
   * for path-vs-name mismatches). Unresolvable ids (e.g. stale Ollama tags) still error, but the
   * payload now names the Host's canonical active model so the Sandbox can correct its selection.
   */
  const requested = ctx.modelRequested?.trim()
  let modelForExecution = ctx.modelRequested
  if (requested) {
    let eff: string | null = null
    try {
      eff = await localLlmManager.getEffectiveChatModelName()
    } catch (e) {
      // The model lookup itself failed: the local LLM is not reachable (not "no active model").
      const reason = e instanceof Error ? e.message : String(e)
      console.warn(`[AI_REQUEST_ERROR] host_effective_model_lookup_failed request_id=${ctx.requestId} reason=${reason}`)
      return {
        wire: buildHostInferenceErrorWire(
          {
            requestId: ctx.requestId,
            handshakeId: ctx.handshakeId,
            hostDeviceId: ctx.hostDeviceId,
            peerDeviceId: ctx.peerDeviceId,
          },
          InternalInferenceErrorCode.LOCAL_LLM_UNAVAILABLE,
          'local LLM not reachable',
          t0,
        ),
        log: {
          ...baseLog,
          duration_ms: Date.now() - t0,
          error_code: InternalInferenceErrorCode.LOCAL_LLM_UNAVAILABLE,
        },
      }
    }
    if (!eff) {
      console.log(
        `[AI_REQUEST_ERROR] ${JSON.stringify({
          origin: 'host_internal_execution',
          modelId: requested,
          errorCode: InternalInferenceErrorCode.HOST_NO_ACTIVE_LOCAL_LLM,
          errorMessage: 'no active model',
        })}`,
      )
      return {
        wire: buildHostInferenceErrorWire(
          {
            requestId: ctx.requestId,
            handshakeId: ctx.handshakeId,
            hostDeviceId: ctx.hostDeviceId,
            peerDeviceId: ctx.peerDeviceId,
          },
          InternalInferenceErrorCode.HOST_NO_ACTIVE_LOCAL_LLM,
          'no active model',
          t0,
        ),
        log: {
          ...baseLog,
          duration_ms: Date.now() - t0,
          error_code: InternalInferenceErrorCode.HOST_NO_ACTIVE_LOCAL_LLM,
        },
      }
    }
    const activeCanonical = canonicalLocalModelName(eff)
    if (!localModelIdsMatch(requested, eff)) {
      console.log(
        `[AI_REQUEST_ERROR] ${JSON.stringify({
          origin: 'host_internal_execution',
          modelId: requested,
          hostActiveModel: activeCanonical,
          errorCode: InternalInferenceErrorCode.MODEL_UNAVAILABLE,
          errorMessage: 'model not active on Host',
        })}`,
      )
      return {
        wire: buildHostInferenceErrorWire(
          {
            requestId: ctx.requestId,
            handshakeId: ctx.handshakeId,
            hostDeviceId: ctx.hostDeviceId,
            peerDeviceId: ctx.peerDeviceId,
          },
          InternalInferenceErrorCode.MODEL_UNAVAILABLE,
          `model not active on Host (active=${activeCanonical})`,
          t0,
        ),
        log: { ...baseLog, duration_ms: Date.now() - t0, error_code: InternalInferenceErrorCode.MODEL_UNAVAILABLE },
      }
    }
    modelForExecution = activeCanonical
  }

  const slot = tryAcquireHostInferenceSlot()
  if (!slot.ok) {
    return {
      wire: buildHostInferenceErrorWire(
        {
          requestId: ctx.requestId,
          handshakeId: ctx.handshakeId,
          hostDeviceId: ctx.hostDeviceId,
          peerDeviceId: ctx.peerDeviceId,
        },
        slot.code,
        'busy',
        t0,
      ),
      log: { ...baseLog, duration_ms: Date.now() - t0, error_code: slot.code },
    }
  }

  const parentAbort = new AbortController()
  try {
    const out = await internalHostOllama.runInternalHostOllamaInference({
      messages: ctx.messages,
      requestedModel: modelForExecution,
      modelAllowlist: policy.modelAllowlist,
      signal: parentAbort.signal,
      temperature: ctx.options?.temperature,
      maxTokens: ctx.options?.max_tokens,
      timeoutMs: policy.timeoutMs,
    })
    console.log(
      `[AI_HOST_EXEC_FIRST_CHUNK] ${JSON.stringify({
        handshakeId: ctx.handshakeId,
        modelId: out.model,
        chunkReceived: String(out.text ?? '').length > 0,
      })}`,
    )
    console.log(
      `[AI_HOST_EXEC_DONE] ${JSON.stringify({
        handshakeId: ctx.handshakeId,
        modelId: out.model,
        outputLength: String(out.text ?? '').length,
        finishReason: 'complete',
      })}`,
    )
    const outBytes = Buffer.byteLength(out.text, 'utf8')
    if (outBytes > policy.maxOutputBytes) {
      return {
        wire: buildHostInferenceErrorWire(
          {
            requestId: ctx.requestId,
            handshakeId: ctx.handshakeId,
            hostDeviceId: ctx.hostDeviceId,
            peerDeviceId: ctx.peerDeviceId,
          },
          InternalInferenceErrorCode.PAYLOAD_TOO_LARGE,
          'output too large',
          t0,
        ),
        log: {
          ...baseLog,
          duration_ms: Date.now() - t0,
          error_code: InternalInferenceErrorCode.PAYLOAD_TOO_LARGE,
        },
      }
    }
    // Provenance was attached+logged exactly once in runInternalHostLocalLlmInference.
    return {
      wire: {
        type: 'internal_inference_result',
        schema_version: INTERNAL_INFERENCE_SCHEMA_VERSION,
        request_id: ctx.requestId,
        handshake_id: ctx.handshakeId,
        sender_device_id: ctx.hostDeviceId,
        target_device_id: ctx.peerDeviceId,
        transport_policy: 'direct_only',
        created_at: new Date().toISOString(),
        model: out.model,
        output: out.text,
        usage: out.usage,
        duration_ms: out.durationMs,
        ...(out.provenance !== undefined ? { provenance: out.provenance } : {}),
      },
      log: {
        model: out.model,
        ...baseLog,
        duration_ms: out.durationMs,
      },
    }
  } catch (e) {
    const m = mapLocalLlmError(e)
    console.log(
      `[AI_REQUEST_ERROR] ${JSON.stringify({
        origin: 'host_internal_execution',
        modelId: ctx.modelRequested?.trim() || null,
        errorCode: m.code,
        errorMessage: m.message,
      })}`,
    )
    return {
      wire: buildHostInferenceErrorWire(
        {
          requestId: ctx.requestId,
          handshakeId: ctx.handshakeId,
          hostDeviceId: ctx.hostDeviceId,
          peerDeviceId: ctx.peerDeviceId,
        },
        m.code,
        m.message,
        t0,
      ),
      log: {
        ...baseLog,
        duration_ms: Date.now() - t0,
        error_code: m.code,
      },
    }
  } finally {
    slot.release()
  }
}

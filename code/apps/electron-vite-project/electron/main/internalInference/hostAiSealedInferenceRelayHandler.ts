/**
 * Host-side handler for inbound sealed Host AI inference REQUESTs (purpose host_ai_request).
 *
 * The dispatcher (sealedServiceRpcRelayDispatch) has verified, replay-claimed, decrypted and
 * acknowledged the v3 envelope. Here: policy and role gates → run the local LLM
 * (hostInferenceExecute.ts) → seal the result with purpose host_ai_response → relay send.
 * Every refusal is answered: with a sealed host_ai_inference_error_v1 when the request id is
 * known, otherwise as a typed outcome the dispatcher reports to the sandbox.
 * INV-ENCRYPT: prompt/completion only inside ciphertext; relay never sees plaintext.
 */

import type { HandshakeRecord } from '../handshake/types'
import { getInstanceId, isHostMode } from '../orchestrator/orchestratorModeStore'
import {
  sealServiceRpc,
  type OpenedServiceRpc,
  type ServiceRpcHandlerOutcome,
} from '../serviceRpc/sealedServiceRpc'
import type { IngestionPollRelayCapsuleContext } from '../email/ingestionPollTrigger/relayCapsuleHandler'
import { sendSealedServiceRpcViaCoordinationRelay } from '../email/ingestionPollTrigger/relaySend'
import { assertRecordForServiceRpc, deriveInternalHostAiPeerRoles } from './policy'
import { runHostInternalInference } from './hostInferenceExecute'
import { InternalInferenceErrorCode } from './errors'
import {
  HOST_AI_INFERENCE_RESULT_INNER_TYPE,
  HOST_AI_INFERENCE_ERROR_INNER_TYPE,
  HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION,
  parseHostAiInferenceRequestFromPlaintext,
  assertInferencePayloadWithinCapsuleLimit,
  type HostAiInferenceResultRelayWire,
  type HostAiInferenceErrorRelayWire,
} from './hostAiSealedInferenceRelayWire'

const L = '[HOST_AI_SEALED_INFERENCE_RELAY]'

export async function handleHostAiSealedInferenceRequest(
  ctx: IngestionPollRelayCapsuleContext,
  opened: OpenedServiceRpc,
): Promise<ServiceRpcHandlerOutcome> {
  const { envelope, record } = opened
  const localDeviceId = getInstanceId().trim()
  const hid = envelope.handshake_id

  const parsed = parseHostAiInferenceRequestFromPlaintext(opened.plaintextJson)
  if (!parsed.ok) {
    console.warn(`${L} refuse reason=wire_invalid handshake=${hid} message_id=${envelope.message_id}`)
    return { ok: false, code: InternalInferenceErrorCode.MALFORMED_SERVICE_MESSAGE, message: parsed.message }
  }
  const req = parsed.wire
  const t0 = Date.now()

  const refuse = async (code: string, message: string, reason: string): Promise<ServiceRpcHandlerOutcome> => {
    console.warn(`${L} refuse reason=${reason} code=${code} request_id=${req.request_id} handshake=${hid}`)
    const sent = await sealAndSendInferenceOutcome(ctx, record, localDeviceId, envelope.sender_device_id, {
      type: HOST_AI_INFERENCE_ERROR_INNER_TYPE,
      schema_version: HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION,
      request_id: req.request_id,
      handshake_id: hid,
      sender_device_id: localDeviceId,
      receiver_device_id: envelope.sender_device_id,
      code,
      message,
      retryable: false,
      duration_ms: Date.now() - t0,
    })
    return sent.ok ? { ok: true } : sent
  }

  // The inner routing must repeat the signed envelope's routing.
  if (req.handshake_id !== hid || req.sender_device_id !== envelope.sender_device_id || req.receiver_device_id !== localDeviceId) {
    return refuse(InternalInferenceErrorCode.MALFORMED_SERVICE_MESSAGE, 'inner routing does not match the envelope', 'routing_mismatch')
  }
  if (!isHostMode()) {
    return refuse(InternalInferenceErrorCode.INVALID_INTERNAL_ROLE, 'this device is not in host mode', 'not_host_mode')
  }
  const ar = assertRecordForServiceRpc(record)
  if (!ar.ok) {
    return refuse(ar.code, 'handshake is not an active, eligible host/sandbox pair', 'policy')
  }
  if (req.expires_at) {
    const exp = Date.parse(req.expires_at)
    if (!Number.isNaN(exp) && t0 > exp) {
      return refuse(InternalInferenceErrorCode.REQUEST_EXPIRED, 'request expired before the host received it', 'expired')
    }
  }
  const roles = deriveInternalHostAiPeerRoles(ar.record, localDeviceId)
  if (!roles.ok || roles.localRole !== 'host') {
    return refuse(InternalInferenceErrorCode.INVALID_INTERNAL_ROLE, 'this device is not the host of the handshake', 'role_mismatch')
  }

  console.log(`${L} request_received request_id=${req.request_id} handshake=${hid} message_id=${envelope.message_id}`)
  console.log(
    `[PHASE3_SEALED_BOUNDARY] host_relay_request_received request_id=${req.request_id} handshake=${hid} (sealed relay — not HOST_AI_SESSION_ENSURE)`,
  )

  const inferResult = await runHostInternalInference({
    handshakeId: req.handshake_id,
    requestId: req.request_id,
    modelRequested: req.model,
    messages: req.messages as Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    options: req.options as { temperature?: number; max_tokens?: number } | undefined,
    peerDeviceId: envelope.sender_device_id,
    hostDeviceId: localDeviceId,
  })

  const wire = inferResult.wire
  let outcome: HostAiInferenceResultRelayWire | HostAiInferenceErrorRelayWire

  if (wire.type === 'internal_inference_result') {
    const outputJson = JSON.stringify({
      type: HOST_AI_INFERENCE_RESULT_INNER_TYPE,
      schema_version: HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION,
      request_id: req.request_id,
      handshake_id: req.handshake_id,
      sender_device_id: localDeviceId,
      receiver_device_id: envelope.sender_device_id,
      model: wire.model,
      output: wire.output,
      duration_ms: wire.duration_ms,
      ...(wire.provenance !== undefined ? { provenance: wire.provenance } : {}),
    })
    if (!assertInferencePayloadWithinCapsuleLimit(outputJson)) {
      outcome = {
        type: HOST_AI_INFERENCE_ERROR_INNER_TYPE,
        schema_version: HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION,
        request_id: req.request_id,
        handshake_id: req.handshake_id,
        sender_device_id: localDeviceId,
        receiver_device_id: envelope.sender_device_id,
        code: 'PAYLOAD_SIZE_EXCEEDED',
        message: 'completion exceeds sealed capsule limit',
        retryable: false,
        duration_ms: wire.duration_ms,
      }
    } else {
      outcome = {
        type: HOST_AI_INFERENCE_RESULT_INNER_TYPE,
        schema_version: HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION,
        request_id: req.request_id,
        handshake_id: req.handshake_id,
        sender_device_id: localDeviceId,
        receiver_device_id: envelope.sender_device_id,
        model: wire.model,
        output: wire.output,
        duration_ms: wire.duration_ms,
        ...(wire.provenance !== undefined ? { provenance: wire.provenance } : {}),
      }
    }
  } else {
    outcome = {
      type: HOST_AI_INFERENCE_ERROR_INNER_TYPE,
      schema_version: HOST_AI_INFERENCE_RELAY_SCHEMA_VERSION,
      request_id: req.request_id,
      handshake_id: req.handshake_id,
      sender_device_id: localDeviceId,
      receiver_device_id: envelope.sender_device_id,
      code: wire.code,
      message: wire.message,
      retryable: wire.retryable,
      duration_ms: wire.duration_ms,
    }
  }

  const sent = await sealAndSendInferenceOutcome(ctx, ar.record, localDeviceId, envelope.sender_device_id, outcome)
  if (!sent.ok) return sent
  console.log(`${L} response_sent request_id=${req.request_id} type=${outcome.type} handshake=${hid}`)
  console.log(
    `[PHASE3_SEALED_BOUNDARY] host_inference_complete request_id=${req.request_id} outcome=${outcome.type} duration_ms=${outcome.duration_ms ?? 'n/a'}`,
  )
  return { ok: true }
}

/** Seal the outcome for the sandbox (purpose host_ai_response) and post it. Failures are typed and logged. */
async function sealAndSendInferenceOutcome(
  ctx: IngestionPollRelayCapsuleContext,
  record: HandshakeRecord,
  localDeviceId: string,
  peerDeviceId: string,
  outcome: HostAiInferenceResultRelayWire | HostAiInferenceErrorRelayWire,
): Promise<ServiceRpcHandlerOutcome> {
  const sealed = sealServiceRpc(ctx.db, {
    handshake_id: record.handshake_id,
    sender_device_id: localDeviceId,
    receiver_device_id: peerDeviceId,
    purpose: 'host_ai_response',
    plaintextJson: outcome,
  })
  if (!sealed.ok) {
    console.error(`${L} response_seal_failed code=${sealed.code} request_id=${outcome.request_id} message=${sealed.message}`)
    return sealed
  }
  const sent = await sendSealedServiceRpcViaCoordinationRelay(ctx.db, record, sealed.envelope, {
    getOidcToken: ctx.getOidcToken,
  })
  if (!sent.ok) {
    console.error(`${L} response_relay_send_failed code=${sent.code} request_id=${outcome.request_id} message=${sent.message}`)
    return sent
  }
  return { ok: true }
}

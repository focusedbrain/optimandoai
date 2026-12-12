/**
 * Sandbox-side handler for inbound sealed Host AI inference RESULT/ERROR (purpose host_ai_response).
 *
 * The dispatcher has verified, replay-claimed, decrypted and acknowledged the v3 envelope.
 * Here: sandbox and policy gates → match request_id to the pending request → resolve the caller.
 * INV-ENCRYPT: completion lives ONLY inside ciphertext — relay never sees plaintext.
 */

import { getInstanceId } from '../orchestrator/orchestratorModeStore'
import { isEffectiveSandboxNode } from '../sandbox/sandboxOutboundPolicy'
import type { OpenedServiceRpc, ServiceRpcHandlerOutcome } from '../serviceRpc/sealedServiceRpc'
import type { IngestionPollRelayCapsuleContext } from '../email/ingestionPollTrigger/relayCapsuleHandler'
import { assertRecordForServiceRpc } from './policy'
import { InternalInferenceErrorCode } from './errors'
import { resolveInternalInferenceByRequestId, type PendingResult } from './pendingRequests'
import {
  parseHostAiInferenceResultOrErrorFromPlaintext,
  HOST_AI_INFERENCE_RESULT_INNER_TYPE,
} from './hostAiSealedInferenceRelayWire'

const L = '[HOST_AI_SEALED_INFERENCE_RESULT_RELAY]'

export async function handleHostAiSealedInferenceResult(
  ctx: IngestionPollRelayCapsuleContext,
  opened: OpenedServiceRpc,
): Promise<ServiceRpcHandlerOutcome> {
  const { envelope, record } = opened
  if (!isEffectiveSandboxNode(ctx.db)) {
    console.warn(`${L} refuse reason=not_sandbox_receiver handshake=${envelope.handshake_id}`)
    return { ok: false, code: InternalInferenceErrorCode.INVALID_INTERNAL_ROLE, message: 'receiver is not a sandbox' }
  }
  const ar = assertRecordForServiceRpc(record)
  if (!ar.ok) {
    console.warn(`${L} refuse reason=policy code=${ar.code} handshake=${envelope.handshake_id}`)
    return { ok: false, code: ar.code, message: 'handshake is not an active, eligible host/sandbox pair' }
  }

  const parsed = parseHostAiInferenceResultOrErrorFromPlaintext(opened.plaintextJson)
  if (!parsed.ok) {
    console.warn(`${L} refuse reason=wire_invalid handshake=${envelope.handshake_id}`)
    return { ok: false, code: InternalInferenceErrorCode.MALFORMED_SERVICE_MESSAGE, message: 'result wire invalid' }
  }
  if (
    parsed.wire.handshake_id !== envelope.handshake_id ||
    parsed.wire.sender_device_id !== envelope.sender_device_id ||
    parsed.wire.receiver_device_id !== getInstanceId().trim()
  ) {
    console.warn(`${L} refuse reason=routing_mismatch handshake=${envelope.handshake_id}`)
    return { ok: false, code: InternalInferenceErrorCode.MALFORMED_SERVICE_MESSAGE, message: 'inner routing does not match the envelope' }
  }

  const wire = parsed.wire
  let pr: PendingResult

  if (wire.type === HOST_AI_INFERENCE_RESULT_INNER_TYPE) {
    pr = {
      kind: 'result',
      output: wire.output,
      model: wire.model,
      duration_ms: wire.duration_ms,
      ...(wire.provenance !== undefined ? { provenance: wire.provenance } : {}),
    }
  } else {
    pr = {
      kind: 'error',
      code: wire.code,
      message: wire.message,
    }
  }

  if (resolveInternalInferenceByRequestId(wire.request_id, pr)) {
    console.log(`${L} resolved request_id=${wire.request_id} type=${wire.type} handshake=${wire.handshake_id}`)
  } else {
    // The caller already gave up (timeout) — nothing waits for this answer; not an error of the sender.
    console.warn(`${L} no_pending request_id=${wire.request_id} handshake=${wire.handshake_id}`)
  }
  return { ok: true }
}

/**
 * Coordination WS dispatch for sealed service RPC v3 capsules (capsule_type "sealed_service_rpc").
 *
 * One place opens every capsule (sealedServiceRpc.openServiceRpc: structure → handshake → pinned
 * signer → signature → expiry → persistent replay claim → decrypt → inner type matches purpose),
 * acknowledges it to the relay, and routes it by its signed `purpose` to exactly one flow handler.
 * No handler opens or claims a capsule itself.
 */

import { getInstanceId } from '../../orchestrator/orchestratorModeStore'
import {
  isSealedServiceRpcCapsule,
  openServiceRpc,
  type OpenedServiceRpc,
  type ServiceRpcHandlerOutcome,
  type ServiceRpcPurpose,
} from '../../serviceRpc/sealedServiceRpc'
import { isIngestionPollServiceRpcShape } from './wire'
import { handleIngestionPollRelayRequest, type IngestionPollRelayCapsuleContext } from './relayCapsuleHandler'
import { handleIngestionPollRelayResult } from './relayResultCapsuleHandler'

const L = '[SEALED_RPC_IN]'

export function isPlaintextIngestionPollRelayCapsule(capsule: Record<string, unknown>): boolean {
  if (isSealedServiceRpcCapsule(capsule)) return false
  return isIngestionPollServiceRpcShape(capsule)
}

type FlowHandler = (ctx: IngestionPollRelayCapsuleContext, opened: OpenedServiceRpc) => Promise<ServiceRpcHandlerOutcome>

const HANDLERS: Readonly<Record<ServiceRpcPurpose, () => Promise<FlowHandler>>> = {
  host_ai_request: async () =>
    (await import('../../internalInference/hostAiSealedInferenceRelayHandler')).handleHostAiSealedInferenceRequest,
  host_ai_response: async () =>
    (await import('../../internalInference/hostAiSealedInferenceRelayResultHandler')).handleHostAiSealedInferenceResult,
  host_ai_signal: async () =>
    (await import('../../internalInference/hostAiUnifiedServiceRpcRelayHandler')).handleHostAiUnifiedServiceRpc,
  ingestion_poll_request: async () => (ctx, opened) => handleIngestionPollRelayRequest(ctx, opened),
  ingestion_poll_result: async () => (ctx, opened) => handleIngestionPollRelayResult(ctx, opened),
  mail_delivery: async () => {
    const m = await import('../sandboxDelivery/relayDeliveryHostHandler')
    return (ctx, opened) => m.handleSandboxEmailDelivery(ctx, opened)
  },
  mail_delivery_ack: async () => (await import('../sandboxDelivery/relayDelivery')).handleSandboxEmailDeliveryAck,
}

export async function tryHandleSealedServiceRpcRelayCapsule(ctx: IngestionPollRelayCapsuleContext): Promise<void> {
  if (isPlaintextIngestionPollRelayCapsule(ctx.capsule)) {
    console.warn(`${L} rejected plaintext ingestion_poll_* on relay — INV-ENCRYPT requires a sealed service RPC`)
    ctx.sendAck([ctx.relayMessageId])
    return
  }
  if (!isSealedServiceRpcCapsule(ctx.capsule)) return

  let localDeviceId = ''
  try {
    localDeviceId = getInstanceId().trim()
  } catch {
    localDeviceId = ''
  }
  const opened = await openServiceRpc(ctx.db, ctx.capsule, { localDeviceId })
  ctx.sendAck([ctx.relayMessageId])
  if (!opened.ok) {
    const e = opened.envelope
    console.warn(
      `${L} reject code=${opened.code} purpose=${e?.purpose ?? '?'} handshake=${e?.handshake_id ?? '?'} ` +
        `message_id=${e?.message_id ?? '?'} relay_message_id=${ctx.relayMessageId} reason=${opened.message}`,
    )
    return
  }

  const { envelope } = opened
  const tag = `purpose=${envelope.purpose} handshake=${envelope.handshake_id} message_id=${envelope.message_id}`
  console.log(`${L} opened ${tag} inner=${opened.innerType}`)
  let outcome: ServiceRpcHandlerOutcome
  try {
    const handler = await HANDLERS[envelope.purpose]()
    outcome = await handler(ctx, opened)
  } catch (err) {
    outcome = { ok: false, code: 'E_SEALED_RPC_HANDLER_FAILED', message: err instanceof Error ? err.message : String(err) }
  }
  if (!outcome.ok) {
    console.warn(`${L} refused code=${outcome.code} ${tag} reason=${outcome.message}`)
  }
}

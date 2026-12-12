/**
 * Inbound Host AI control-plane over sealed service RPC v3 (purpose host_ai_signal, flag-gated).
 * The dispatcher has verified, replay-claimed, decrypted and acknowledged the envelope.
 * Here: pair policy → inner-type gate → inner routing equals the signed envelope's routing →
 * dispatch to the existing p2p_signal consumer.
 */

import type { OpenedServiceRpc, ServiceRpcHandlerOutcome } from '../serviceRpc/sealedServiceRpc'
import type { IngestionPollRelayCapsuleContext } from '../email/ingestionPollTrigger/relayCapsuleHandler'
import {
  assertSandboxMayReceiveSealedServiceRpcInnerType,
  isEffectiveSandboxNode,
} from '../sandbox/sandboxOutboundPolicy'
import {
  HOST_AI_P2P_SIGNAL_UNIFIED_RELAY_INNER_TYPE,
  parseHostAiP2pSignalUnifiedRelayWire,
  parseP2pSignalPayloadFromUnifiedRelayBody,
} from './hostAiUnifiedServiceRpcRelayWire'
import { assertRecordForServiceRpc } from './policy'

export const HOST_PERMITTED_HOST_AI_UNIFIED_RELAY_INNER_TYPES: ReadonlySet<string> = new Set([
  HOST_AI_P2P_SIGNAL_UNIFIED_RELAY_INNER_TYPE,
])

export function assertHostMayReceiveHostAiUnifiedRelayInnerType(
  innerType: string,
): { ok: true } | { ok: false; innerType: string; message: string } {
  const t = typeof innerType === 'string' ? innerType.trim() : ''
  if (!t) {
    return { ok: false, innerType: t || '(empty)', message: 'sealed service-RPC inner type required' }
  }
  if (HOST_PERMITTED_HOST_AI_UNIFIED_RELAY_INNER_TYPES.has(t)) {
    return { ok: true }
  }
  return {
    ok: false,
    innerType: t,
    message: 'host rejects sealed inner type for unified Host AI relay',
  }
}

function assertLocalMayReceiveHostAiUnifiedRelayInner(
  db: unknown,
  innerType: string,
): { ok: true } | { ok: false; message: string } {
  if (isEffectiveSandboxNode(db)) {
    const v = assertSandboxMayReceiveSealedServiceRpcInnerType(innerType)
    if (!v.ok) return { ok: false, message: v.message }
    return { ok: true }
  }
  const v = assertHostMayReceiveHostAiUnifiedRelayInnerType(innerType)
  if (!v.ok) return { ok: false, message: v.message }
  return { ok: true }
}

export type HostAiUnifiedRelayHandlerDeps = {
  dispatchP2pSignal?: (
    msg: Record<string, unknown>,
    relayMessageId: string,
    getDb?: () => unknown,
  ) => boolean
}

let handlerDepsOverride: HostAiUnifiedRelayHandlerDeps | null = null

export function _setHostAiUnifiedRelayHandlerDepsForTests(deps: HostAiUnifiedRelayHandlerDeps | null): void {
  handlerDepsOverride = deps
}

const L = '[HOST_AI_UNIFIED_RELAY_IN]'

/** Handle an opened host_ai_signal envelope. Refused while the unified relay flag is off. */
export async function handleHostAiUnifiedServiceRpc(
  ctx: IngestionPollRelayCapsuleContext,
  opened: OpenedServiceRpc,
): Promise<ServiceRpcHandlerOutcome> {
  const { envelope } = opened
  const tag = `handshake=${envelope.handshake_id} message_id=${envelope.message_id}`
  const { isUnifiedServiceRpcRelayEnabled } = await import('./unifiedServiceRpcRelayFlags')
  if (!isUnifiedServiceRpcRelayEnabled()) {
    console.warn(`${L} refuse reason=unified_relay_disabled ${tag}`)
    return { ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_DISABLED', message: 'unified Host AI relay is off on the receiver' }
  }

  const ar = assertRecordForServiceRpc(opened.record)
  if (!ar.ok) {
    console.warn(`${L} refuse reason=policy code=${ar.code} ${tag}`)
    return { ok: false, code: ar.code, message: 'handshake is not an active, eligible host/sandbox pair' }
  }

  const gate = assertLocalMayReceiveHostAiUnifiedRelayInner(ctx.db, opened.innerType)
  if (!gate.ok) {
    console.warn(`${L} refuse reason=inner_forbidden inner=${opened.innerType} ${tag}`)
    return { ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_FORBIDDEN', message: gate.message }
  }

  const wire = parseHostAiP2pSignalUnifiedRelayWire(opened.inner)
  if (!wire.ok) {
    console.warn(`${L} refuse reason=wire_invalid ${tag}`)
    return { ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_INVALID', message: 'p2p signal wire invalid' }
  }

  // The inner routing (and the handshake named in the p2p body) must repeat the signed envelope's.
  if (
    wire.wire.handshake_id !== envelope.handshake_id ||
    wire.wire.sender_device_id !== envelope.sender_device_id ||
    wire.wire.receiver_device_id !== envelope.receiver_device_id
  ) {
    console.warn(`${L} refuse reason=routing_mismatch ${tag}`)
    return { ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_INVALID', message: 'inner routing does not match the envelope' }
  }

  const payloadParse = parseP2pSignalPayloadFromUnifiedRelayBody(wire.wire.p2p_signal_body)
  if (!payloadParse.ok) {
    console.warn(`${L} refuse reason=p2p_body_invalid ${tag}`)
    return { ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_INVALID', message: 'p2p signal body invalid' }
  }
  const bodyHid = payloadParse.payload.handshake_id
  if (bodyHid !== undefined && bodyHid !== envelope.handshake_id) {
    console.warn(`${L} refuse reason=p2p_body_handshake_mismatch ${tag}`)
    return { ok: false, code: 'E_HOST_AI_UNIFIED_RELAY_INVALID', message: 'p2p signal names another handshake' }
  }

  const dispatch =
    handlerDepsOverride?.dispatchP2pSignal ??
    (await import('./relayP2pSignalHandler')).tryHandleCoordinationP2pSignal
  const msg = {
    type: 'p2p_signal',
    id: ctx.relayMessageId,
    payload: payloadParse.payload,
  }
  console.log(
    `${L} dispatch signal_type=${String(payloadParse.payload.signal_type ?? '?')} handshake=${wire.wire.handshake_id} relay_message_id=${ctx.relayMessageId}`,
  )
  dispatch(msg, ctx.relayMessageId, () => ctx.db)
  return { ok: true }
}

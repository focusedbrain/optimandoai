/**
 * Sandbox-side handler for inbound sealed poll triggers (purpose ingestion_poll_request).
 *
 * The dispatcher has verified, replay-claimed, decrypted and acknowledged the v3 envelope.
 * Here: inner-type gate → idempotent poll run → seal result (purpose ingestion_poll_result) → relay send.
 * INV-ENCRYPT: both directions sealed; relay never sees plaintext counts/ids.
 * INV-RELAY-BLIND: routing + ciphertext only on the wire.
 */

import { getHandshakeRecord } from '../../handshake/db'
import type { HandshakeRecord, SSOSession } from '../../handshake/types'
import { getInstanceId } from '../../orchestrator/orchestratorModeStore'
import { assertSandboxMayReceiveSealedServiceRpcInnerType, assertSandboxMaySealServiceRpcInnerType } from '../../sandbox/sandboxOutboundPolicy'
import {
  sealServiceRpc,
  type OpenedServiceRpc,
  type SealedServiceRpcEnvelope,
  type ServiceRpcHandlerOutcome,
} from '../../serviceRpc/sealedServiceRpc'
import {
  DEFAULT_POLL_IDEMPOTENCY_TTL_MS,
  getPollOutcomeFromIdempotencyCache,
  storePollOutcomeInIdempotencyCache,
} from './pollIdempotencyCache'
import { handleIngestionPollRequest, type IngestionPollReceiverDeps } from './receiver'
import {
  sendSealedServiceRpcViaCoordinationRelay,
  type SealedRelayCapsuleSender,
  type SealedRelaySendResult,
} from './relaySend'
import {
  INGESTION_POLL_SCHEMA_VERSION,
  isValidIngestionPollBaseEnvelope,
  type IngestionPollErrorWire,
  type IngestionPollRequestWire,
  type IngestionPollResultWire,
} from './wire'

export type IngestionPollRelayCapsuleContext = {
  relayMessageId: string
  capsule: Record<string, unknown>
  db: unknown
  ssoSession: SSOSession
  sendAck: (ids: string[]) => void
  getOidcToken: () => Promise<string | null>
  /**
   * Tell the sender, through the relay, that its capsule was not processed: WS `beap_ingest_ack`
   * with status "error", the typed code, and row_id = the envelope's message_id.
   */
  rejectToSender?: (r: { handshakeId: string; messageId: string; code: string }) => void
}

export type IngestionPollRelayHandlerDeps = {
  getRecord?: (db: unknown, handshakeId: string) => HandshakeRecord | null | undefined
  receiverDeps?: Partial<IngestionPollReceiverDeps>
  sendSealedRelay?: (
    db: unknown,
    record: HandshakeRecord,
    envelope: SealedServiceRpcEnvelope,
    deps?: { sendCapsule?: SealedRelayCapsuleSender; getOidcToken?: () => Promise<string | null> },
  ) => Promise<SealedRelaySendResult>
  idempotencyTtlMs?: number
}

let handlerDepsOverride: IngestionPollRelayHandlerDeps | null = null

export function _setIngestionPollRelayHandlerDepsForTests(deps: IngestionPollRelayHandlerDeps | null): void {
  handlerDepsOverride = deps
}

function buildProtocolErrorWire(
  envelope: SealedServiceRpcEnvelope,
  localDeviceId: string,
  requestId: string,
  code: string,
  message: string,
): IngestionPollErrorWire {
  return {
    type: 'ingestion_poll_error',
    schema_version: INGESTION_POLL_SCHEMA_VERSION,
    request_id: requestId,
    handshake_id: envelope.handshake_id,
    sender_device_id: localDeviceId,
    target_device_id: envelope.sender_device_id,
    created_at: new Date().toISOString(),
    code,
    message,
  }
}

async function sealAndSendPollOutcome(
  db: unknown,
  record: HandshakeRecord,
  localDeviceId: string,
  hostDeviceId: string,
  outcome: IngestionPollResultWire | IngestionPollErrorWire,
  ctx: IngestionPollRelayCapsuleContext,
  deps: IngestionPollRelayHandlerDeps,
): Promise<ServiceRpcHandlerOutcome> {
  const sealPermit = assertSandboxMaySealServiceRpcInnerType(outcome.type)
  if (!sealPermit.ok) {
    console.error(
      `[IngestionPollTrigger] sealed relay response blocked by egress inner-type gate. request_id=${outcome.request_id} inner=${sealPermit.innerType}`,
    )
    return { ok: false, code: sealPermit.code, message: sealPermit.message }
  }

  const sealed = sealServiceRpc(db, {
    handshake_id: record.handshake_id,
    sender_device_id: localDeviceId,
    receiver_device_id: hostDeviceId,
    purpose: 'ingestion_poll_result',
    plaintextJson: outcome,
  })
  if (!sealed.ok) {
    console.error(
      `[IngestionPollTrigger] sealed relay response seal failed. request_id=${outcome.request_id} code=${sealed.code} message=${sealed.message}`,
    )
    return sealed
  }

  const sendSealedRelay = deps.sendSealedRelay ?? sendSealedServiceRpcViaCoordinationRelay
  const sent = await sendSealedRelay(db, record, sealed.envelope, {
    getOidcToken: ctx.getOidcToken,
  })

  if (!sent.ok) {
    console.error(
      `[IngestionPollTrigger] sealed relay response send failed. request_id=${outcome.request_id} code=${sent.code}`,
    )
    return sent
  }

  console.log(
    `[IngestionPollTrigger] sealed relay response sent. request_id=${outcome.request_id} inner=${outcome.type} handshake=${record.handshake_id}`,
  )
  return { ok: true }
}

async function executePollWithIdempotency(
  req: IngestionPollRequestWire,
  localDeviceId: string,
  deps: IngestionPollReceiverDeps,
  ttlMs: number,
): Promise<IngestionPollResultWire | IngestionPollErrorWire> {
  const cached = getPollOutcomeFromIdempotencyCache(req.request_id)
  if (cached) {
    console.log(
      `[IngestionPollTrigger] idempotent replay — cached outcome, no provider re-fetch. request_id=${req.request_id}`,
    )
    return cached
  }

  const outcome = await handleIngestionPollRequest(req, localDeviceId, deps)
  storePollOutcomeInIdempotencyCache(req.request_id, outcome, ttlMs)
  return outcome
}

/**
 * Handle one opened poll trigger on the sandbox. Every refusal with a known request id is answered
 * with a sealed ingestion_poll_error; anything else is returned typed to the dispatcher.
 */
export async function handleIngestionPollRelayRequest(
  ctx: IngestionPollRelayCapsuleContext,
  opened: OpenedServiceRpc,
  deps: IngestionPollRelayHandlerDeps = handlerDepsOverride ?? {},
): Promise<ServiceRpcHandlerOutcome> {
  const { envelope, record, inner } = opened
  const localDeviceId = getInstanceId().trim()
  const getRecord = deps.getRecord ?? ((db, hid) => getHandshakeRecord(db as never, hid))

  const receiveGate = assertSandboxMayReceiveSealedServiceRpcInnerType(opened.innerType)
  if (!receiveGate.ok) {
    console.warn(
      `[IngestionPollTrigger] sealed relay forbidden inner type — not running poll. inner=${receiveGate.innerType}`,
    )
    return { ok: false, code: receiveGate.code, message: receiveGate.message }
  }

  if (!isValidIngestionPollBaseEnvelope(inner) || inner.type !== 'ingestion_poll_request') {
    const requestId = typeof inner.request_id === 'string' && inner.request_id ? inner.request_id : envelope.message_id
    const err = buildProtocolErrorWire(
      envelope,
      localDeviceId,
      requestId,
      'E_INGESTION_POLL_PROTOCOL',
      'inner envelope is not a valid ingestion_poll_request',
    )
    return sealAndSendPollOutcome(ctx.db, record, localDeviceId, envelope.sender_device_id, err, ctx, deps)
  }

  const req = inner as unknown as IngestionPollRequestWire
  const receiverDeps: IngestionPollReceiverDeps = {
    db: ctx.db,
    getRecord: (hid) => getRecord(ctx.db, hid),
    ...deps.receiverDeps,
  }

  const ttlMs = deps.idempotencyTtlMs ?? DEFAULT_POLL_IDEMPOTENCY_TTL_MS
  const outcome = await executePollWithIdempotency(req, localDeviceId, receiverDeps, ttlMs)
  return sealAndSendPollOutcome(ctx.db, record, localDeviceId, envelope.sender_device_id, outcome, ctx, deps)
}

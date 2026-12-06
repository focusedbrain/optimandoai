/**
 * Hand a built BEAP package to the outbound queue and the relay, then wait briefly for the
 * recipient's ingest acknowledgement. Moved unchanged from `handshake.sendBeapViaP2P`; used by
 * `beap.composeAndSend` (step 9). The caller has already checked the send source, sandbox
 * lockdown, handshake state, capability and endpoint.
 */
import { enqueueOutboundCapsule, processOutboundQueue, type ProcessOutboundQueueResult } from './outboundQueue'
import { formatLocalInternalRelayValidationJson } from './internalRelayOutboundGuards'
import { notifyBeapDeliveryAck, waitForBeapDeliveryAck } from '../p2p/beapDeliveryAck'

export type OidcTokenGetter = () => Promise<string | null>

export async function deliverBeapPackageViaP2P(
  db: any,
  handshakeId: string,
  targetEndpoint: string,
  pkg: object,
  _msgId: string,
  getOidcToken: OidcTokenGetter,
): Promise<Record<string, unknown> & { success: boolean }> {
  // `pkg` is parsed JSON: BEAP message package (header/metadata/envelope|payload) from the extension,
  // or a capsule envelope — coordination `/beap/capsule` accepts both (see coordination-service).
  const pkgHeader = (pkg as Record<string, unknown>).header
  const pkgEncoding = pkgHeader && typeof pkgHeader === 'object'
    ? (pkgHeader as Record<string, unknown>).encoding as string | undefined
    : undefined
  console.log(`[BEAP_MSG_SEND] package_created messageId=${_msgId} encoding=${pkgEncoding ?? 'unknown'} handshake=${handshakeId}`)
  console.log(`[BEAP_MSG_SEND] target_selected messageId=${_msgId} handshake=${handshakeId} endpoint=${targetEndpoint} transport=relay_queue`)
  console.log(`[BEAP_MSG_SEND] send_attempt messageId=${_msgId} handshake=${handshakeId}`)
  console.log(`[P2P-SEND] Enqueuing capsule for handshake ${handshakeId} → ${targetEndpoint}`)
  const enqCap = enqueueOutboundCapsule(db, handshakeId, targetEndpoint, pkg)
  if (!enqCap.enqueued) {
    const errJson = formatLocalInternalRelayValidationJson({
      phase: 'enqueue_guard',
      invariant: enqCap.invariant,
      message: enqCap.message,
      missing_fields: enqCap.missing_fields,
    })
    console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=enqueue_validation_failed invariant=${enqCap.invariant}`)
    return {
      success: false,
      delivered: false,
      queued: false,
      error: errJson,
      code: 'LOCAL_INTERNAL_RELAY_VALIDATION_FAILED',
    }
  }
  // Register before transport — ingest ACK can arrive while processOutboundQueue is in flight.
  const BEAP_INGEST_ACK_WAIT_MS = 15_000
  const ackWaitPromise = waitForBeapDeliveryAck(handshakeId, BEAP_INGEST_ACK_WAIT_MS)
  const deliveryResult = await processOutboundQueue(db, getOidcToken)
  const d = deliveryResult as ProcessOutboundQueueResult
  console.log(
    '[P2P-SEND] Delivery result:',
    JSON.stringify({
      delivered_peer_live: d.delivered,
      relay_transport_accepted: d.relayTransportAccepted,
      code: d.code,
      coordinationRelayDelivery: d.coordinationRelayDelivery,
      http_status: d.http_status,
      error: d.error,
    }),
  )
  let ingestConfirmed = d.recipient_ingest_confirmed === true
  let ingestRowId = typeof d.ingest_row_id === 'string' ? d.ingest_row_id : undefined
  if (!ingestConfirmed) {
    const ackRowIdFromWait = await ackWaitPromise
    if (ackRowIdFromWait) {
      ingestConfirmed = true
      ingestRowId = ackRowIdFromWait
      console.log(
        `[BEAP_MSG_SEND] ingest_ack_wait_resolved messageId=${_msgId} handshake=${handshakeId} rowId=${ackRowIdFromWait}`,
      )
    }
  }
  console.log(
    `[BEAP_MSG_SEND] send_response messageId=${_msgId} relayAccepted=${d.relayTransportAccepted === true} delivered=${d.delivered ?? false} code=${d.code ?? 'none'} relay=${d.coordinationRelayDelivery ?? 'none'} recipientIngestConfirmed=${ingestConfirmed}`,
  )
  if (ingestConfirmed) {
    notifyBeapDeliveryAck(handshakeId, ingestRowId ?? `ingest-${_msgId}`)
  }
  // Failure: no HTTP transport success to relay/direct (or terminal HTTP error), or outbound backoff.
  if (d.relayTransportAccepted !== true) {
    console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=${d.error ?? 'relay_rejected'} code=${d.code ?? 'none'}`)
    return {
      success: false,
      delivered: d.delivered,
      error: d.error ?? 'Delivery failed — capsule queued for retry',
      queued: d.queued !== false,
      ...(d.code && { code: d.code }),
      ...(d.last_queue_error !== undefined && { last_queue_error: d.last_queue_error }),
      ...(d.retry_count !== undefined && { retry_count: d.retry_count }),
      ...(d.max_retries !== undefined && { max_retries: d.max_retries }),
      ...(d.remaining_ms !== undefined && { remaining_ms: d.remaining_ms }),
      ...(d.next_retry_at !== undefined && { next_retry_at: d.next_retry_at }),
      ...(d.failure_class !== undefined && { failure_class: d.failure_class }),
      ...(d.healing_status !== undefined && { healing_status: d.healing_status }),
      ...(d.http_status !== undefined && { http_status: d.http_status }),
      ...(d.response_body_snippet !== undefined && { response_body_snippet: d.response_body_snippet }),
      ...(d.outbound_debug !== undefined && { outbound_debug: d.outbound_debug }),
      ...(d.derived_outgoing_relay_capsule_type !== undefined && {
        derived_outgoing_relay_capsule_type: d.derived_outgoing_relay_capsule_type,
      }),
    }
  }
  // Relay accepted: HTTP 200 (live) or 202 (queued for recipient) — not the same as peer live receipt.
  return {
    success: true,
    delivered: d.delivered,
    relayTransportAccepted: true,
    recipient_ingest_confirmed: ingestConfirmed,
    ...(ingestRowId ? { ingest_row_id: ingestRowId } : {}),
    ...(d.code === 'QUEUED_RECIPIENT_OFFLINE' ? { queued: true as const } : {}),
    ...(d.code && { code: d.code }),
    ...(d.healing_status !== undefined && { healing_status: d.healing_status }),
    ...(d.coordinationRelayDelivery && {
      coordinationRelayDelivery: d.coordinationRelayDelivery,
    }),
  }
}

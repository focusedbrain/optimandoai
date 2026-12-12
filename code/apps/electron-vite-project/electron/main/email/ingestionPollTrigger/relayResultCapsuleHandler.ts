/**
 * Host-side handler for inbound sealed poll RESULT/ERROR (purpose ingestion_poll_result).
 *
 * The dispatcher has verified, replay-claimed, decrypted and acknowledged the v3 envelope.
 * Here: match request_id to pending → recordHostIngestionPollAck → resolve async UI.
 * INV-ENCRYPT: plaintext ingestion_poll_* on relay is rejected in sealedServiceRpcRelayDispatch.
 */

import { BrowserWindow } from 'electron'
import { isEffectiveSandboxNode } from '../../sandbox/sandboxOutboundPolicy'
import type { OpenedServiceRpc, ServiceRpcHandlerOutcome } from '../../serviceRpc/sealedServiceRpc'
import {
  recordHostIngestionPollAck,
  type HostIngestionPollAck,
} from './hostAckStore'
import { resolveHostIngestionPollCompletion } from './hostIngestionPollCompletion'
import { resolveHostIngestionPollPending } from './hostPendingStore'
import type { IngestionPollRelayCapsuleContext } from './relayCapsuleHandler'
import {
  INGESTION_POLL_SCHEMA_VERSION,
  isValidIngestionPollBaseEnvelope,
  type IngestionPollErrorWire,
  type IngestionPollResultWire,
} from './wire'

export function mapIngestionPollWireToHostAck(
  accountId: string,
  wire: IngestionPollResultWire | IngestionPollErrorWire,
): HostIngestionPollAck {
  if (wire.type === 'ingestion_poll_result') {
    return {
      accountId,
      requestId: wire.request_id,
      pollStatus: wire.poll_status,
      fetched: wire.fetched,
      depackaged: wire.depackaged,
      delivered: wire.delivered,
      held: wire.held,
      at: Date.now(),
    }
  }
  const pollStatus =
    wire.code === 'E_INGESTION_POLL_EXPIRED' || wire.code === 'E_INGESTION_POLL_LINK_DOWN'
      ? 'trigger_unreachable'
      : wire.code === 'E_INGESTION_POLL_FORBIDDEN' || wire.code === 'E_INGESTION_POLL_AUTH'
        ? 'held_fetch_failed'
        : wire.code
  return {
    accountId,
    requestId: wire.request_id,
    pollStatus,
    fetched: 0,
    depackaged: 0,
    delivered: 0,
    held: 0,
    at: Date.now(),
  }
}

/**
 * The sandbox rejected the sealed trigger with a typed code (relay error ack): finish the pending
 * poll as that error, exactly as a sealed `ingestion_poll_error` result would.
 */
export function completeHostIngestionPollAsRejected(requestId: string, code: string): boolean {
  const pending = resolveHostIngestionPollPending(requestId)
  if (!pending) return false
  const ack = mapIngestionPollWireToHostAck(pending.accountId, {
    type: 'ingestion_poll_error',
    schema_version: INGESTION_POLL_SCHEMA_VERSION,
    request_id: requestId,
    code,
    message: `the sandbox rejected the sealed poll trigger (${code})`,
  } as IngestionPollErrorWire)
  recordHostIngestionPollAck(ack)
  resolveHostIngestionPollCompletion(ack)
  notifyHostIngestionPollAsyncComplete(ack)
  console.warn(`[IngestionPollTrigger] host trigger rejected by sandbox. request_id=${requestId} code=${code}`)
  return true
}

export type IngestionPollResultRelayHandlerDeps = {
  onAckRecorded?: (ack: HostIngestionPollAck) => void
}

let handlerDepsOverride: IngestionPollResultRelayHandlerDeps | null = null

export function _setIngestionPollResultRelayHandlerDepsForTests(
  deps: IngestionPollResultRelayHandlerDeps | null,
): void {
  handlerDepsOverride = deps
}

function notifyHostIngestionPollAsyncComplete(ack: HostIngestionPollAck): void {
  const payload = {
    accountId: ack.accountId,
    requestId: ack.requestId,
    pollStatus: ack.pollStatus,
    fetched: ack.fetched,
    delivered: ack.delivered,
    held: ack.held,
    at: ack.at,
  }
  BrowserWindow.getAllWindows().forEach((w) => {
    try {
      if (!w.isDestroyed() && w.webContents) {
        w.webContents.send('email:hostIngestionPollComplete', payload)
      }
    } catch {
      /* ignore */
    }
  })
}

/** Handle an opened poll result/error on the host. */
export async function handleIngestionPollRelayResult(
  ctx: IngestionPollRelayCapsuleContext,
  opened: OpenedServiceRpc,
  deps: IngestionPollResultRelayHandlerDeps = handlerDepsOverride ?? {},
): Promise<ServiceRpcHandlerOutcome> {
  // Poll results are host-only: the host registered the pending request before it sent the trigger.
  if (isEffectiveSandboxNode(ctx.db)) {
    console.warn(`[IngestionPollTrigger] poll result refused on a sandbox. handshake=${opened.envelope.handshake_id}`)
    return { ok: false, code: 'E_INGESTION_POLL_FORBIDDEN', message: 'poll results are accepted only by the host' }
  }
  const inner = opened.inner
  if (!isValidIngestionPollBaseEnvelope(inner)) {
    console.warn('[IngestionPollTrigger] host sealed result — invalid poll wire envelope')
    return { ok: false, code: 'E_INGESTION_POLL_PROTOCOL', message: 'invalid poll result wire' }
  }

  const wire = inner as unknown as IngestionPollResultWire | IngestionPollErrorWire
  const pending = resolveHostIngestionPollPending(wire.request_id)
  if (!pending) {
    console.log(
      `[IngestionPollTrigger] host sealed result ignored (no pending / duplicate). request_id=${wire.request_id}`,
    )
    return { ok: true }
  }

  const ack = mapIngestionPollWireToHostAck(pending.accountId, wire)
  recordHostIngestionPollAck(ack)
  resolveHostIngestionPollCompletion(ack)
  deps.onAckRecorded?.(ack)
  notifyHostIngestionPollAsyncComplete(ack)

  console.log(
    `[IngestionPollTrigger] host sealed result ack. request_id=${ack.requestId} account=${ack.accountId} ` +
      `status=${ack.pollStatus} fetched=${ack.fetched} delivered=${ack.delivered} held=${ack.held}`,
  )
  return { ok: true }
}

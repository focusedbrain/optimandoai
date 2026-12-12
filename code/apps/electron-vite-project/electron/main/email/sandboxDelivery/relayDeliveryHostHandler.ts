/**
 * Host side of sandbox → host mail delivery over the coordination relay (decision D-38).
 *
 * Takes a sealed `sandbox_email_delivery` (sealed service RPC v3, purpose mail_delivery) from
 * the paired sandbox, writes the guest-derived content to this host's inbox (the host never
 * sees raw MIME), deduplicates per account + provider message id (delivery is at-least-once),
 * and answers with a sealed `sandbox_email_delivery_ack` (purpose mail_delivery_ack) so the
 * sandbox stops resending. The dispatcher has verified, replay-claimed, decrypted and
 * acknowledged the envelope before this runs.
 *
 * INV-5: ids and codes in logs; never message content.
 */

import type { HandshakeRecord } from '../../handshake/types'
import {
  sealServiceRpc,
  type OpenedServiceRpc,
  type ServiceRpcHandlerOutcome,
} from '../../serviceRpc/sealedServiceRpc'
import {
  SANDBOX_EMAIL_DELIVERY_SCHEMA_VERSION,
  isSandboxEmailDeliveryShape,
  writeSandboxDeliveryToHostInbox,
  type SandboxDeliveryHostWriter,
  type SandboxEmailDeliveryWire,
} from '../../critical-jobs/remote/sandboxEmailDelivery'
import { assertRecordForServiceRpc, deriveInternalHostAiPeerRoles } from '../../internalInference/policy'
import { getInstanceId } from '../../orchestrator/orchestratorModeStore'
import { SANDBOX_EMAIL_DELIVERY_ACK_TYPE, type SandboxEmailDeliveryAckWire } from './relayDelivery'
import type { IngestionPollRelayCapsuleContext } from '../ingestionPollTrigger/relayCapsuleHandler'

type DeliveryWire = SandboxEmailDeliveryWire & { trigger_account_id?: string; account_email?: string }

export interface SandboxDeliveryRelayHostDeps {
  writer?: SandboxDeliveryHostWriter
  /** Host account ids with their mailbox address. */
  listAccounts?: () => Promise<Array<{ id: string; email: string }>>
  isDuplicate?: (db: unknown, accountId: string, sourceMessageId: string) => boolean
  sendAck?: (
    db: unknown,
    record: HandshakeRecord,
    ack: SandboxEmailDeliveryAckWire,
    ctx: IngestionPollRelayCapsuleContext,
  ) => Promise<ServiceRpcHandlerOutcome>
  notifyInbox?: () => void
  localDeviceId?: () => string
}

/**
 * Which host account the row belongs to: the host account with the same mailbox address,
 * else the trigger account (the host account whose Sync started the poll), else the
 * sandbox read-account id (the row then shows under an unknown account — logged).
 */
export function resolveHostAccountForDelivery(
  wire: DeliveryWire,
  hostAccounts: ReadonlyArray<{ id: string; email: string }>,
): { accountId: string; via: 'email' | 'trigger' | 'sandbox_account' } {
  const email = (wire.account_email ?? '').trim().toLowerCase()
  if (email) {
    const hit = hostAccounts.find((a) => a.email.trim().toLowerCase() === email)
    if (hit) return { accountId: hit.id, via: 'email' }
  }
  const trigger = (wire.trigger_account_id ?? '').trim()
  if (trigger && hostAccounts.some((a) => a.id === trigger)) return { accountId: trigger, via: 'trigger' }
  return { accountId: wire.account_id, via: 'sandbox_account' }
}

function defaultIsDuplicate(db: unknown, accountId: string, sourceMessageId: string): boolean {
  try {
    const row = (db as { prepare: (s: string) => { get: (...a: unknown[]) => unknown } })
      .prepare('SELECT 1 FROM inbox_messages WHERE account_id = ? AND email_message_id = ? LIMIT 1')
      .get(accountId, sourceMessageId)
    return !!row
  } catch {
    return false
  }
}

async function defaultListAccounts(): Promise<Array<{ id: string; email: string }>> {
  const { emailGateway } = await import('../gateway')
  const list = await emailGateway.listAccounts()
  return list.map((a) => ({ id: a.id, email: a.email }))
}

async function defaultSendAck(
  db: unknown,
  record: HandshakeRecord,
  ack: SandboxEmailDeliveryAckWire,
  ctx: IngestionPollRelayCapsuleContext,
  senderDeviceId: string,
  receiverDeviceId: string,
): Promise<ServiceRpcHandlerOutcome> {
  const sealed = sealServiceRpc(db, {
    handshake_id: record.handshake_id,
    sender_device_id: senderDeviceId,
    receiver_device_id: receiverDeviceId,
    purpose: 'mail_delivery_ack',
    plaintextJson: ack,
  })
  if (!sealed.ok) {
    console.error(`[SandboxDelivery] receipt seal failed. delivery_id=${ack.delivery_id} code=${sealed.code}`)
    return sealed
  }
  const { sendSealedServiceRpcViaCoordinationRelay } = await import('../ingestionPollTrigger/relaySend')
  const sent = await sendSealedServiceRpcViaCoordinationRelay(db, record, sealed.envelope, { getOidcToken: ctx.getOidcToken })
  if (!sent.ok) {
    console.error(`[SandboxDelivery] receipt send failed. delivery_id=${ack.delivery_id} code=${sent.code}`)
    return sent
  }
  return { ok: true }
}

/** Handle an opened `sandbox_email_delivery` on the host. */
export async function handleSandboxEmailDelivery(
  ctx: IngestionPollRelayCapsuleContext,
  opened: OpenedServiceRpc,
  deps: SandboxDeliveryRelayHostDeps = {},
): Promise<ServiceRpcHandlerOutcome> {
  const { envelope, record, inner } = opened

  // Only an internal, same-principal, ACTIVE pair where the PEER is the sandbox may deliver.
  const gate = assertRecordForServiceRpc(record)
  const localDeviceId = (deps.localDeviceId ?? getInstanceId)().trim()
  const roles = deriveInternalHostAiPeerRoles(record, localDeviceId)
  if (!gate.ok || !roles.ok || roles.localRole !== 'host' || roles.peerRole !== 'sandbox') {
    console.warn(`[SandboxDelivery] delivery refused — not from this host's paired sandbox. handshake=${envelope.handshake_id}`)
    return {
      ok: false,
      code: gate.ok ? 'E_SANDBOX_DELIVERY_NOT_PAIRED' : gate.code,
      message: "delivery is accepted only by this sandbox's paired host",
    }
  }
  if (!isSandboxEmailDeliveryShape(inner) || inner.schema_version !== SANDBOX_EMAIL_DELIVERY_SCHEMA_VERSION) {
    console.warn(`[SandboxDelivery] delivery refused — invalid wire. handshake=${envelope.handshake_id}`)
    return { ok: false, code: 'E_SANDBOX_DELIVERY_INVALID', message: 'invalid sandbox_email_delivery wire' }
  }
  const wire = inner as DeliveryWire
  const pairRecord = gate.record
  const hostDeviceId = roles.localCoordinationDeviceId
  const sandboxDeviceId = roles.peerCoordinationDeviceId

  const reply = async (status: SandboxEmailDeliveryAckWire['status'], reason?: string): Promise<ServiceRpcHandlerOutcome> => {
    const ack: SandboxEmailDeliveryAckWire = {
      type: SANDBOX_EMAIL_DELIVERY_ACK_TYPE,
      schema_version: 1,
      delivery_id: wire.delivery_id,
      handshake_id: record.handshake_id,
      account_id: wire.account_id,
      source_message_id: wire.source_message_id,
      status,
      ...(reason ? { reason } : {}),
    }
    if (deps.sendAck) return deps.sendAck(ctx.db, pairRecord, ack, ctx)
    return defaultSendAck(ctx.db, pairRecord, ack, ctx, hostDeviceId, sandboxDeviceId)
  }

  if (!wire.depackaged_result?.ok) {
    return reply('failed', 'depackaged_result_not_ok')
  }

  let hostAccounts: Array<{ id: string; email: string }> = []
  try {
    hostAccounts = await (deps.listAccounts ?? defaultListAccounts)()
  } catch {
    hostAccounts = []
  }
  const target = resolveHostAccountForDelivery(wire, hostAccounts)
  if (target.via === 'sandbox_account') {
    console.warn(`[SandboxDelivery] no matching host account — row keeps the sandbox account id. delivery_id=${wire.delivery_id}`)
  }

  if ((deps.isDuplicate ?? defaultIsDuplicate)(ctx.db, target.accountId, wire.source_message_id)) {
    console.log(`[SandboxDelivery] duplicate delivery — already in inbox. delivery_id=${wire.delivery_id}`)
    return reply('duplicate')
  }

  try {
    const r = await (deps.writer ?? writeSandboxDeliveryToHostInbox)(ctx.db, target.accountId, wire.depackaged_result, {
      sourceMessageId: wire.source_message_id,
      receivedAt: wire.received_at,
      folder: wire.folder,
      handshakeId: wire.handshake_id,
    })
    console.log(`[SandboxDelivery] stored via relay. delivery_id=${wire.delivery_id} inbox_row_id=${r.inboxRowId ?? 'null'}`)
    const out = await reply('stored')
    ;(deps.notifyInbox ?? defaultNotifyInbox)()
    return out
  } catch (err) {
    const code = err instanceof Error ? err.message.slice(0, 80) : 'host_write_failed'
    console.warn(`[SandboxDelivery] host write failed. delivery_id=${wire.delivery_id} err=${code}`)
    return reply('failed', 'host_write_failed')
  }
}

function defaultNotifyInbox(): void {
  void import('../beapInboxDashboardNotify').then((m) => m.notifyBeapInboxDashboard(null)).catch(() => {})
}

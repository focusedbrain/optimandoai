/**
 * Coordination WebSocket Client — Persistent connection to optirando.com for instant capsule delivery.
 *
 * When use_coordination is true, maintains a WebSocket to coordination.optirando.com.
 * Receives capsules via push, sends ACKs after processing, auto-reconnects on disconnect.
 */

import { createHash, randomUUID } from 'crypto'
import WebSocket from 'ws'
import type { P2PConfig } from './p2pConfig'
import type { SSOSession } from '../handshake/types'
import { processIncomingInput } from '../ingestion/ingestionPipeline'
import { processHandshakeCapsule } from '../handshake/enforcement'
import { canonicalRebuild } from '../handshake/canonicalRebuild'
import { buildDefaultReceiverPolicy } from '../handshake/types'
import {
  insertIngestionAuditRecord,
  insertQuarantineRecord,
} from '../ingestion/persistenceDb'
import { getHandshakeRecord, needsCanonicalRelayDeviceIdForCoordination } from '../handshake/db'
import { processBeapPackageInline, shouldAckRelayAfterInline } from '../email/beapEmailIngestion'
import { maybeEnqueueInitialContextSyncAfterInboundAccept } from './coordinationHandshakePostIngest'
import { retryDeferredInitialContextSyncForInternalHandshake } from '../handshake/contextSyncEnqueue'
import { unsealContextSyncCapsuleIfNeeded } from '../handshake/contextSyncSeal'
import {
  setP2PHealthCoordinationConnected,
  setP2PHealthCoordinationDisconnected,
  setP2PHealthCoordinationError,
  setP2PHealthCoordinationLastPush,
  setP2PHealthCoordinationReconnectAttempts,
} from './p2pHealth'
import { noteRelaySessionStarted, recordRelayWireContract, relayWireContractRefusal } from './relayWireContractState'
import { getInstanceId } from '../orchestrator/orchestratorModeStore'
import { computeSamePrincipalCoordinationSkipOwn } from './coordinationSamePrincipalInbound'
import { wireDeclaresSamePrincipal } from '../handshake/samePrincipalWire'
import { requestCoordinationFlushQueued } from './coordinationFlushQueued'
import {
  normalizeCoordinationUrlForLocalDial,
  normalizeCoordinationWsUrlForLocalDial,
} from './coordinationUrlLocalDial'
import { getCanonicalRelayDeviceId, logDeviceIdBinding } from './relayDeviceBinding'
import { relayIdentitySnapshot } from './relayIdentity'
import { tryHandleCoordinationP2pSignal } from '../internalInference/relayP2pSignalHandler'
import type { ReasonCode } from '../vault/capabilityBroker'
import { notifyBeapDeliveryAck } from './beapDeliveryAck'
import { postPeerDeliveryAckToSender } from './peerDeliveryAck'
import { SEALED_SERVICE_RPC_CAPSULE_TYPE, handshakeRoutingView } from '@repo/ingestion-core'
import { tryHandleSealedServiceRpcRelayCapsule } from '../email/ingestionPollTrigger/sealedServiceRpcRelayDispatch'
import { handleSealedServiceRpcRejection } from '../serviceRpc/sealedServiceRpcOutbox'

/** Send JSON on the open coordination WS (recipient → relay → sender ingest ack). */
let _coordinationWsJsonSender: ((payload: Record<string, unknown>) => boolean) | null = null

export function publishBeapIngestAckOverCoordinationRelay(opts: {
  relayId: string
  handshakeId: string
  rowId: string
  status?: 'ok' | 'error'
  /** A capability-broker ReasonCode, or a typed sealed service RPC code (E_SEALED_RPC_*, flow codes). */
  reasonCode?: ReasonCode | string
  retryable?: boolean
}): void {
  if (!_coordinationWsJsonSender) {
    console.error(
      `[BEAP_DELIVERY] coordination_ingest_ack_not_sent (no open coordination socket) relayId=${opts.relayId} handshake=${opts.handshakeId} rowId=${opts.rowId} status=${opts.status ?? 'ok'}`,
    )
    return
  }
  const ok = _coordinationWsJsonSender({
    type: 'beap_ingest_ack',
    relay_id: opts.relayId,
    handshake_id: opts.handshakeId,
    row_id: opts.rowId,
    status: opts.status ?? 'ok',
    ...(opts.reasonCode ? { reason_code: opts.reasonCode } : {}),
    ...(opts.retryable === true ? { retryable: true } : {}),
  })
  if (ok) {
    console.log(
      `[BEAP_DELIVERY] coordination_ingest_ack_published relayId=${opts.relayId} handshake=${opts.handshakeId} rowId=${opts.rowId}`,
    )
  }
}

/**
 * Map a legacy error string returned by processBeapPackageInline (or thrown
 * by it) to a canonical ReasonCode from the capability broker.
 *
 * The legacy strings use the inverted outer/inner naming from before W2-P4.
 * "outer_vault_not_ready" / "outer_vault_unavailable" both mean the inner
 * vault (vaultService master-password session) is not unlocked, per W2-P4
 * canon.  Do not change the legacy strings — they are external and consumed
 * by UI / callers.  Only the mapping here uses the canonical names.
 */
function mapErrorToReasonCode(error: string): { reasonCode: ReasonCode; retryable: boolean } {
  if (
    error.includes('outer_vault_not_ready') ||
    error.includes('outer_vault_unavailable') ||
    error.includes('vault_not_ready') ||
    error.includes('vault_unavailable')
  ) {
    return { reasonCode: 'inner_vault_locked', retryable: true }
  }
  if (error.includes('start_failed') || error.includes('not_ready_after_start')) {
    return { reasonCode: 'validator_unhealthy', retryable: true }
  }
  if (error.includes('key_provider') || error.includes('key provider')) {
    return { reasonCode: 'key_provider_unbound', retryable: true }
  }
  if (error.includes('validator') || error.includes('Validation service')) {
    return { reasonCode: 'validator_unhealthy', retryable: true }
  }
  // Generic fallback — maps to the closest existing code.
  return { reasonCode: 'validator_unhealthy', retryable: true }
}

/**
 * Returns true when a better-sqlite3 error is a primary-key constraint
 * violation (expected during dedup inserts).
 */
function isDuplicatePrimaryKey(err: unknown): boolean {
  if (err instanceof Error) {
    const code = (err as any).code as string | undefined
    return (
      code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
      code === 'SQLITE_CONSTRAINT'
    )
  }
  return false
}

/**
 * In-memory buffer for context_sync capsules that arrived before the accept was processed.
 * Key = handshake_id, value = { capsule, id, ssoSession } to replay after accept.
 * Used by both the WS path (incoming accept) and the IPC accept path (acceptor machine).
 */
const pendingContextSyncBuffer = new Map<string, { capsule: unknown; id: string; ssoSession: SSOSession }>()

/**
 * Called after a handshake transitions to ACCEPTED (either by receiving an incoming accept
 * capsule OR by the local accept IPC handler). Replays any buffered early context_sync.
 */
export function replayBufferedContextSync(
  handshakeId: string,
  db: any,
  ssoSession: SSOSession,
  getOidcToken: () => Promise<string | null>,
): void {
  const buffered = pendingContextSyncBuffer.get(handshakeId)
  if (!buffered) return
  console.log('[Coordination] Replaying buffered context_sync for handshake=', handshakeId)
  pendingContextSyncBuffer.delete(handshakeId)
  // sendAckFn is a no-op here — the capsule was already buffered without ACKing.
  // If the replay succeeds the relay will eventually retry and get ACKed then, or
  // the poller will handle it. The important thing is we process it locally.
  const noopAck = (_ids: string[]) => {}
  setImmediate(() => {
    processCapsuleInternal(buffered.id, buffered.capsule, db, buffered.ssoSession, noopAck, getOidcToken, undefined)
  })
}

const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 16000, 30000]

function getReconnectDelay(attempt: number): number {
  return RECONNECT_DELAYS[Math.min(attempt, RECONNECT_DELAYS.length - 1)]
}

export interface CoordinationCapsuleMessage {
  type: 'capsule'
  id: string
  handshake_id?: string
  capsule: unknown
}

export interface CoordinationWsClient {
  connect(): Promise<void>
  disconnect(): void
  isConnected(): boolean
  onCapsule(handler: (msg: CoordinationCapsuleMessage) => Promise<void>): void
  sendAck(ids: string[]): void
}

async function processCapsuleInternal(
  id: string,
  capsule: unknown,
  db: any,
  ssoSession: SSOSession,
  sendAckFn: (ids: string[]) => void,
  getOidcToken: () => Promise<string | null>,
  onHandshakeUpdated?: () => void,
): Promise<void> {
  // Routing reads only (v4: from the core); nothing here is trusted before enforcement verifies.
  const capObj = handshakeRoutingView(capsule) ?? {}
  const capsuleType = (capObj?.capsule_type as string) ?? 'unknown'
  const handshakeId = (capObj?.handshake_id as string) ?? 'unknown'
  console.log('[INITIATOR-RECV] Received capsule for handshake:', handshakeId)
  console.log('[INITIATOR-RECV] Capsule type:', capsuleType)
  const capsuleSenderId = (capObj?.sender_wrdesk_user_id as string) ?? ''
  const localUserId = ssoSession.wrdesk_user_id
  const samePrincipal =
    !!(capsuleSenderId && localUserId && capsuleSenderId === localUserId)
  console.log('[Coordination] Processing capsule:', id, 'type=', capsuleType, 'handshake=', handshakeId)

  // Skip capsules we sent ourselves (relay echoes them back).
  // For revoke/refresh/context_sync the sender is us — processing our own capsule would
  // fail verify_handshake_ownership on the receiving side.
  //
  // Internal (same-principal) handshakes: both devices share wrdesk_user_id, so same-principal
  // does NOT imply "this device authored it". Skip only when sender_device_id matches this
  // device (or is ambiguous — see below). Normal handshakes: unchanged — same principal => skip.
  if (samePrincipal) {
    const capDeviceRaw = capObj.sender_device_id
    const capDevice = typeof capDeviceRaw === 'string' ? capDeviceRaw.trim() : ''
    let localDevice = ''
    try {
      localDevice = getInstanceId()?.trim() ?? ''
    } catch {
      /* Vitest / non-Electron */
    }

    let samePrincipalForLog: boolean | null = null
    let recordLookup: 'skipped' | 'found' | 'missing' = 'skipped'
    let senderDeviceForLog = ''
    let localDeviceForLog = ''
    let localRoleForLog: 'initiator' | 'acceptor' | null = null
    let record: ReturnType<typeof getHandshakeRecord> = null
    if (db && handshakeId && handshakeId !== 'unknown') {
      record = getHandshakeRecord(db, handshakeId)
      if (record) {
        recordLookup = 'found'
        samePrincipalForLog = record.same_principal === true
        localRoleForLog = record.local_role
        if (record.same_principal === true) {
          senderDeviceForLog = capDevice
          localDeviceForLog = localDevice
        }
      } else {
        recordLookup = 'missing'
      }
    }

    const wireSamePrincipal = wireDeclaresSamePrincipal(capObj)
    const isInternalInboundContext = record?.same_principal === true || wireSamePrincipal

    if (isInternalInboundContext && (!capDevice || !localDevice)) {
      const reasonCode = 'INTERNAL_WS_INBOUND_DEVICE_IDENTITY_INCOMPLETE'
      const detail =
        'Internal same-principal WS push requires sender_device_id and local orchestrator device_id; not ACKing — relay will retry'
      console.warn(
        '[Coordination][INTERNAL_INBOUND_REJECT]',
        JSON.stringify({
          code: reasonCode,
          trace: 'internal_inbound_device_identity_incomplete',
          ts: new Date().toISOString(),
          relay_message_id: id,
          handshake_id: handshakeId,
          capsule_type: capsuleType,
          record_same_principal: record ? record.same_principal === true : null,
          wire_same_principal: wireSamePrincipal,
          has_capsule_sender_device_id: Boolean(capDevice),
          has_local_orchestrator_device_id: Boolean(localDevice),
          decision: 'quarantine_no_ack',
        }),
      )
      if (db) {
        try {
          const rawInputHash = createHash('sha256').update(`${id}:${handshakeId}`).digest('hex')
          insertQuarantineRecord(db, {
            raw_input_hash: rawInputHash,
            source_type: 'coordination_ws',
            origin_classification: 'handshake',
            input_classification: 'rejected',
            validation_reason_code: reasonCode,
            validation_details: detail,
            provenance_json: JSON.stringify({
              relay_message_id: id,
              handshake_id: handshakeId,
              capsule_type: capsuleType,
              record_same_principal: record ? record.same_principal === true : null,
              wire_same_principal: wireSamePrincipal,
            }),
          })
        } catch {
          /* non-fatal */
        }
      }
      return
    }

    const skipAsOwnCapsule = computeSamePrincipalCoordinationSkipOwn({
      hasDb: !!db,
      handshakeId,
      record,
      capsuleSenderDeviceId: capDevice,
      localDeviceId: localDevice,
      capsuleDeclaresSamePrincipal: wireSamePrincipal,
    })
    if (samePrincipalForLog === true || recordLookup !== 'found') {
      console.log(
        '[Coordination][hs-trace]',
        JSON.stringify({
          trace: 'same_principal_skip_decision',
          ts: new Date().toISOString(),
          relay_message_id: id,
          handshake_id: handshakeId,
          same_principal: samePrincipalForLog,
          record_lookup: recordLookup,
          capsule_type: capsuleType,
          sender_wrdesk_user_id: capsuleSenderId || null,
          local_wrdesk_user_id: localUserId || null,
          sender_device_id: senderDeviceForLog || null,
          local_device_id: localDeviceForLog || null,
          decision: skipAsOwnCapsule ? 'skip_own_ack' : 'process_ingest',
          local_role: localRoleForLog,
          skip_as_own_capsule: skipAsOwnCapsule,
        }),
      )
    }
    if (skipAsOwnCapsule) {
      console.log('[Coordination] Skipping own capsule (sender=local user):', id, 'type=', capsuleType)
      sendAckFn([id])
      return
    }
  }

  if (!db) {
    // Nothing stored: do not acknowledge, the relay delivers it again (crypto-design section 6).
    console.error('[Coordination] DB check: FAILED — getHandshakeDb() returned null')
    console.log(`[COORDINATION_WS] relay_ack_withheld relayId=${id} reason=ledger_db_unavailable retryable=true`)
    return
  }
  console.log('[Coordination] DB check: OK')

  try {
    const capsuleJson = typeof capsule === 'string' ? capsule : JSON.stringify(capsule)
    const rawInput = {
      body: capsuleJson,
      mime_type: 'application/vnd.beap+json' as const,
      headers: { 'content-type': 'application/vnd.beap+json' },
    }

    console.log('[Coordination] Calling processIncomingInput for:', id, 'capsuleType=', capsuleType)
    const result = await processIncomingInput(rawInput, 'coordination_ws', {
      channel_id: 'coordination_ws',
      mime_type: 'application/vnd.beap+json',
    })
    console.log('[Coordination] processIncomingInput returned: success=', result.success, 'reason=', (result as any).reason ?? 'n/a', 'target=', (result as any).distribution?.target ?? 'n/a')

    if (db) {
      try {
        insertIngestionAuditRecord(db, result.audit)
      } catch { /* non-fatal */ }
    }

    if (!result.success) {
      console.warn('[Coordination] Capsule rejected:', result.reason)
      if (db) {
        try {
          insertQuarantineRecord(db, {
            raw_input_hash: result.audit.raw_input_hash,
            source_type: result.audit.source_type,
            origin_classification: result.audit.origin_classification,
            input_classification: result.audit.input_classification,
            validation_reason_code: result.validation_reason_code ?? 'INTERNAL_VALIDATION_ERROR',
            validation_details: result.reason,
            provenance_json: JSON.stringify(result.audit),
          })
        } catch (quarantineErr: unknown) {
          if (isDuplicatePrimaryKey(quarantineErr)) {
            // Expected: same capsule arrived twice; quarantine already recorded. No-op.
          } else {
            console.warn('[QUARANTINE] unexpected insert error', {
              message: (quarantineErr as any)?.message,
              capsuleId: id,
            })
          }
        }
      }
      console.log(`[COORDINATION_WS] relay_ack_sent relayId=${id} reason=ok retryable=false outcome=quarantine_ingestion_rejected`)
      sendAckFn([id])
      return
    }

    const { distribution } = result
    if (distribution.target === 'message_relay') {
      console.log('[Coordination] BEAP capsule received via WS push')
      // BEAP message package (qBEAP/pBEAP): validate-before-write via sealed pipeline (B-4)
      const msgCapsule = distribution.validated_capsule!.capsule
      let handshakeId = (msgCapsule?.handshake_id as string)?.trim() || ''
      if (!handshakeId || handshakeId === '__relay_message__') {
        const header = msgCapsule?.header
        if (header && typeof header === 'object') {
          const rb = (header as Record<string, unknown>).receiver_binding
          if (rb && typeof rb === 'object') {
            const hid = (rb as Record<string, unknown>).handshake_id
            if (typeof hid === 'string' && hid.trim()) handshakeId = hid.trim()
          }
        }
      }
      if (!handshakeId) handshakeId = '__relay_message__'
      const ingestMsgId = randomUUID()
      console.log(
        `[BEAP_MSG_RECEIVE] ingest_received messageId=${ingestMsgId} relayId=${id} handshake=${handshakeId} transport=coordination_ws`,
      )
      if (!db) {
        console.log(`[COORDINATION_WS] relay_ack_withheld relayId=${id} reason=ledger_db_unavailable retryable=true`)
        return
      }
      console.log(`[BEAP_MSG_RECEIVE] validation_started messageId=${ingestMsgId}`)
      let r: Awaited<ReturnType<typeof processBeapPackageInline>>
      try {
        r = await processBeapPackageInline(db, capsuleJson, handshakeId, {
          session: ssoSession,
          sourceType: 'coordination_ws',
          receivedAt: new Date().toISOString(),
        })
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err)
        console.error('[Coordination] processBeapPackageInline failed:', reason)
        const { reasonCode, retryable } = mapErrorToReasonCode(reason)
        if (retryable) {
          console.log(`[COORDINATION_WS] relay_ack_withheld relayId=${id} reason=${reasonCode} retryable=true`)
          return
        }
        console.log(`[COORDINATION_WS] relay_ack_sent relayId=${id} reason=${reasonCode} retryable=false`)
        sendAckFn([id])
        return
      }

      if (r.outcome === 'inbox') {
        console.log('[Coordination] BEAP message sealed into inbox, handshake=', handshakeId)
        setP2PHealthCoordinationLastPush()
        if (r.rowId) {
          publishBeapIngestAckOverCoordinationRelay({
            relayId: id,
            handshakeId,
            rowId: r.rowId,
            status: 'ok',
          })
          postPeerDeliveryAckToSender(db, handshakeId, r.rowId)
        }
        console.log(`[COORDINATION_WS] relay_ack_sent relayId=${id} reason=ok retryable=false outcome=inbox`)
        sendAckFn([id])
        return
      }
      if (r.outcome === 'quarantine') {
        console.log('[Coordination] BEAP message quarantined, handshake=', handshakeId)
        setP2PHealthCoordinationLastPush()
        console.log(`[COORDINATION_WS] relay_ack_sent relayId=${id} reason=ok retryable=false outcome=quarantine`)
        sendAckFn([id])
        return
      }

      const failReason = r.error ?? 'processing_failed'
      console.warn('[Coordination] BEAP inline processing failed, handshake=', handshakeId, failReason)
      const failCode = r.reasonCode ?? mapErrorToReasonCode(failReason).reasonCode
      const failRetryable = r.retryable ?? mapErrorToReasonCode(failReason).retryable
      if (r.rowId) {
        publishBeapIngestAckOverCoordinationRelay({
          relayId: id,
          handshakeId,
          rowId: r.rowId,
          status: 'error',
          reasonCode: failCode,
          retryable: failRetryable,
        })
      }
      // Acknowledge only when the package is stored or the failure is permanent; a retryable
      // failure with nothing stored is delivered again by the relay.
      if (!shouldAckRelayAfterInline({ ...r, retryable: failRetryable })) {
        console.log(`[COORDINATION_WS] relay_ack_withheld relayId=${id} reason=${failCode} retryable=true`)
        return
      }
      console.log(`[COORDINATION_WS] relay_ack_sent relayId=${id} reason=${failCode} retryable=${failRetryable}`)
      sendAckFn([id])
      return
    }
    if (distribution.target !== 'handshake_pipeline') {
      console.log('[Coordination] Capsule routed to', distribution.target, '— ACKing (not handshake_pipeline)')
      sendAckFn([id])
      return
    }

    const rebuildResult = canonicalRebuild(distribution.validated_capsule!.capsule)
    if (!rebuildResult.ok) {
      console.warn('[Coordination] Canonical rebuild rejected:', rebuildResult.reason)
      sendAckFn([id])
      return
    }

    let canonicalValidated = {
      ...distribution.validated_capsule!,
      capsule: rebuildResult.capsule as any,
    }

    // Fail-closed gate: context_sync content travels sealed (blind-courier invariant).
    // Reject plaintext content and unseal context_blocks_sealed before it reaches
    // processHandshakeCapsule / ingestContextBlocks. No-op for other capsule types.
    const unsealResult = await unsealContextSyncCapsuleIfNeeded(db, getHandshakeRecord, canonicalValidated.capsule as Record<string, unknown>)
    if (!unsealResult.ok) {
      console.warn(`[Coordination] ${unsealResult.code}:`, unsealResult.message)
      sendAckFn([id])
      return
    }
    canonicalValidated = { ...canonicalValidated, capsule: unsealResult.capsule as any }

    console.log('[Coordination] Calling processHandshakeCapsule for:', id, 'capsuleType=', capsuleType)
    const stateBeforeIngest = getHandshakeRecord(db, handshakeId)?.state ?? 'unknown'
    let handshakeResult: ReturnType<typeof processHandshakeCapsule>
    try {
      handshakeResult = processHandshakeCapsule(
        db,
        canonicalValidated,
        buildDefaultReceiverPolicy(),
        ssoSession,
      )
    } catch (phcErr: any) {
      console.error('[Coordination] processHandshakeCapsule THREW:', phcErr?.message ?? phcErr, 'stack=', phcErr?.stack?.slice(0, 300))
      sendAckFn([id])
      return
    }
    console.log('[Coordination] processHandshakeCapsule returned: success=', handshakeResult.success, 'reason=', (handshakeResult as any).reason ?? 'n/a')

    if (handshakeResult.success && !handshakeResult.handshakeRecord) {
      // Phase 4 (Q1): inbound initiate staged as a Connect offer — no
      // relationship row exists until consent [IX.3.1].
      console.log('[Coordination] Inbound initiate staged as Connect offer:', {
        handshake_id: handshakeId,
        offer_id: (handshakeResult as { offerId?: string }).offerId ?? null,
      })
      setP2PHealthCoordinationLastPush()
      onHandshakeUpdated?.()
      sendAckFn([id])
      return
    }

    if (handshakeResult.success) {
      const capRebuilt = rebuildResult.capsule as { capsule_type?: unknown; capsule_hash?: unknown }
      maybeEnqueueInitialContextSyncAfterInboundAccept(db, ssoSession, {
        handshakeResult,
        wireCapsuleType: capRebuilt?.capsule_type,
        acceptCapsuleHash: typeof capRebuilt?.capsule_hash === 'string' ? capRebuilt.capsule_hash : '',
        ingress_path: 'coordination_ws',
      })
      const newState = handshakeResult.handshakeRecord?.state ?? 'unknown'
      console.log('[Coordination] processHandshakeCapsule result: success, newState=', newState, 'capsuleType=', capsuleType, 'seq=', (rebuildResult.capsule as any)?.seq)
      if (capsuleType === 'revoke') {
        console.log('[Coordination] REVOKE processed successfully — handshake', handshakeId, 'is now REVOKED locally')
      }
      setP2PHealthCoordinationLastPush()
      onHandshakeUpdated?.()

      const record = handshakeResult.handshakeRecord!

      if (record.same_principal === true) {
        let ldIngest = ''
        try {
          ldIngest = getInstanceId()?.trim() ?? ''
        } catch {
          /* non-Electron */
        }
        const capIngest = rebuildResult.capsule as unknown as Record<string, unknown>
        const sd =
          typeof capIngest.sender_device_id === 'string' ? capIngest.sender_device_id.trim() : null
        console.log(
          '[Coordination][hs-trace]',
          JSON.stringify({
            trace: 'handshake_state_after_ingest',
            ts: new Date().toISOString(),
            relay_message_id: id,
            handshake_id: record.handshake_id,
            same_principal: record.same_principal === true,
            capsule_type:
              typeof capIngest.capsule_type === 'string' ? capIngest.capsule_type : capsuleType,
            sender_wrdesk_user_id:
              typeof capIngest.sender_wrdesk_user_id === 'string'
                ? capIngest.sender_wrdesk_user_id
                : null,
            local_wrdesk_user_id: ssoSession.wrdesk_user_id,
            sender_device_id: sd,
            local_device_id: ldIngest || null,
            decision: `ingest_ok_state_${stateBeforeIngest}_to_${newState}`,
            local_role: record.local_role,
            state_before: stateBeforeIngest,
            state_after: newState,
          }),
        )
      }

      // Initial context_sync after inbound accept: `maybeEnqueueInitialContextSyncAfterInboundAccept` (shared hook).
      if (newState === 'ACCEPTED') {
        // After accept succeeds: replay any context_sync that arrived early (before accept).
        const buffered = pendingContextSyncBuffer.get(record.handshake_id)
        if (buffered) {
          console.log('[Coordination] Replaying buffered context_sync for handshake=', record.handshake_id)
          pendingContextSyncBuffer.delete(record.handshake_id)
          setImmediate(() => {
            processCapsuleInternal(buffered.id, buffered.capsule, db, buffered.ssoSession, sendAckFn, getOidcToken, onHandshakeUpdated)
          })
        }
      }

      /* Trigger: inbound handshake pipeline commit (any capsule) — same principal may have just
       * become routing-complete in this transaction; retry one id only if pending. */
      retryDeferredInitialContextSyncForInternalHandshake(db, record.handshake_id, ssoSession, getOidcToken)

      // Each side independently sends exactly one context_sync (seq=1) after accept.
      // Both sides reach ACTIVE when they receive the other's seq=1. No reverse is needed.
      const capObjRebuilt = rebuildResult.capsule as unknown as Record<string, unknown>
      console.log('[Coordination] Capsule processed: type=', capObjRebuilt?.capsule_type, 'seq=', capObjRebuilt?.seq, 'newState=', newState)
    } else {
      console.warn('[Coordination] Handshake rejected:', handshakeResult.reason, 'failedStep=', handshakeResult.failedStep)
      if (capsuleType === 'revoke') {
        console.error('[Coordination] REVOKE capsule REJECTED — handshake', handshakeId, 'remains ACTIVE! reason=', handshakeResult.reason, 'failedStep=', handshakeResult.failedStep)
      }
      // For context_sync capsules rejected due to ordering issues (arrived before the accept
      // was processed — acceptor not yet in the record), buffer them locally and replay after
      // the accept capsule succeeds. Also keep NOT ACKing so the relay retries as a fallback.
      // INVALID_STATE_TRANSITION is included: context_sync may arrive while state is still
      // PENDING_ACCEPT/PENDING_REVIEW (before user accepts) — replay after accept.
      const isTransientContextSyncRejection =
        capsuleType === 'context_sync' &&
        (handshakeResult.reason === 'HANDSHAKE_OWNERSHIP_VIOLATION' ||
         handshakeResult.reason === 'CHAIN_INTEGRITY_VIOLATION' ||
         handshakeResult.reason === 'INVALID_CHAIN' ||
         handshakeResult.reason === 'SIGNATURE_INVALID' ||
         handshakeResult.reason === 'INVALID_STATE_TRANSITION')
      if (isTransientContextSyncRejection) {
        console.warn('[Coordination] Buffering early context_sync for handshake=', handshakeId, '— will replay after accept')
        // Store the latest version — if relay sends multiple retries before accept, keep only the freshest
        pendingContextSyncBuffer.set(handshakeId, { capsule, id, ssoSession })
        return // Do not sendAckFn — let relay retry too as a fallback
      }
    }

    sendAckFn([id])
    console.log('[Coordination] ACK sent for:', id)
  } catch (err: any) {
    console.error('[Coordination] Capsule processing failed:', err?.message ?? err, err)
    // relay_ack_skipped: unhandled exception in the pipeline — capsuleId may be
    // partially parsed.  Not acking lets the relay retry on reconnect.
    console.log(`[COORDINATION_WS] relay_ack_skipped relayId=${id} reason=pipeline_exception message=${err?.message ?? 'unknown'}`)
  }
}

/**
 * Test seam: same async stack as an inbound coordination WebSocket push (processIncomingInput →
 * processHandshakeCapsule → maybeEnqueueInitialContextSyncAfterInboundAccept). No socket.
 */
export function processCoordinationInboundCapsuleForTest(
  id: string,
  capsule: unknown,
  db: any,
  ssoSession: SSOSession,
  getOidcToken?: () => Promise<string | null>,
  onHandshakeUpdated?: () => void,
  /** Receives the relay acknowledgements (default: none recorded). */
  sendAck?: (ids: string[]) => void,
): Promise<void> {
  const tokenFn = getOidcToken ?? (async () => null)
  const ack = sendAck ?? ((_ids: string[]) => {})
  return processCapsuleInternal(id, capsule, db, ssoSession, ack, tokenFn, onHandshakeUpdated)
}

export function createCoordinationWsClient(
  config: P2PConfig,
  getDb: () => any,
  getSsoSession: () => SSOSession | undefined,
  getOidcToken: () => Promise<string | null>,
  opts?: { onHandshakeUpdated?: () => void },
): CoordinationWsClient {
  const onHandshakeUpdated = opts?.onHandshakeUpdated
  let ws: WebSocket | null = null
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let capsuleHandler: ((msg: CoordinationCapsuleMessage) => Promise<void>) | null = null
  let pendingAcks: string[] = []
  let ackFlushTimer: ReturnType<typeof setTimeout> | null = null
  let lastActivityAt = 0
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  /** When true, `close` must not schedule reconnect (logout / explicit shutdown). */
  let intentionalShutdown = false

  // Watchdog: if WS appears open but no traffic for >90s, force-close and reconnect.
  // This catches the case where the socket silently dies (no 'close' event fired).
  const startHeartbeat = (): void => {
    if (heartbeatTimer) return
    lastActivityAt = Date.now()
    // 15 s interval — half the server's apparent 30 s inactivity timeout.
    // Both a WebSocket-level PING frame and an application-level {"type":"ping"}
    // message are sent so either style of activity tracking on the relay keeps
    // the connection alive.
    heartbeatTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return

      try {
        ws.ping()
      } catch (err: any) {
        console.warn('[Coordination] Heartbeat ping failed:', err?.message)
      }

      try {
        ws.send(JSON.stringify({ type: 'ping' }))
      } catch {
        // Non-fatal — WS-frame ping already sent above.
      }

      const staleSec = (Date.now() - lastActivityAt) / 1000
      if (staleSec > 90) {
        console.warn('[Coordination] WS stale for', Math.round(staleSec), 's — forcing reconnect')
        ws.terminate?.()
        ws = null
        setP2PHealthCoordinationDisconnected()
        scheduleReconnect()
      }
    }, 15_000)
  }

  const stopHeartbeat = (): void => {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
  }

  const bumpActivity = (): void => { lastActivityAt = Date.now() }

  const flushAcks = (): void => {
    if (pendingAcks.length === 0 || !ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify({ type: 'ack', ids: pendingAcks }))
      pendingAcks = []
    } catch (err: any) {
      console.warn('[Coordination] ACK send failed:', err?.message)
    }
    if (ackFlushTimer) {
      clearTimeout(ackFlushTimer)
      ackFlushTimer = null
    }
  }

  const scheduleAckFlush = (): void => {
    if (ackFlushTimer) return
    ackFlushTimer = setTimeout(flushAcks, 50)
  }

  const sendAck = (ids: string[]): void => {
    if (ids.length === 0) return
    pendingAcks.push(...ids)
    scheduleAckFlush()
  }

  const connect = async (): Promise<void> => {
    intentionalShutdown = false
    // One socket per client. The relay keeps one connection per (user, device) and
    // terminates the older one when a second arrives; a second socket from this client
    // therefore evicts the first, whose close used to start yet another connect — an
    // endless eviction loop. A caller that finds a socket open or opening waits for it.
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (!config.use_coordination || !config.coordination_enabled) {
      console.log('[Coordination] Skipping connect: use_coordination=', config.use_coordination, 'coordination_enabled=', config.coordination_enabled)
      return
    }
    const wsUrl = normalizeCoordinationWsUrlForLocalDial(config.coordination_ws_url?.trim() ?? '')
    if (!wsUrl) {
      console.log('[Coordination] Skipping connect: no coordination_ws_url')
      return
    }

    const token = await getOidcToken()
    if (!token?.trim()) {
      setP2PHealthCoordinationError('No OIDC token — please log in')
      scheduleReconnect()
      return
    }

    const sso = getSsoSession()
    const idSnap = relayIdentitySnapshot(sso)
    const canonicalDev = getCanonicalRelayDeviceId()
    let needsDeviceId = false
    try {
      const db = getDb()
      needsDeviceId = needsCanonicalRelayDeviceIdForCoordination(db)
    } catch {
      needsDeviceId = false
    }
    logDeviceIdBinding('pre_ws_connect', {
      source: 'getCanonicalRelayDeviceId',
      value: canonicalDev,
      account: idSnap.relay_user_id ?? null,
      sub: idSnap.sub ?? null,
      wss_device_id: canonicalDev?.trim() ? canonicalDev : 'default',
      internal_handshake_requires_device_id: needsDeviceId,
      register_handshake_device_expectation: 'same as outbound sender_device_id when present',
    })
    if (needsDeviceId && !canonicalDev?.trim()) {
      const msg =
        'Orchestrator instance id is required for an active internal handshake — refusing relay WebSocket without device_id (would register as default and miss device-scoped live push).'
      console.error(
        '[DEVICE_ID_BINDING] BLOCKED pre_ws_connect',
        JSON.stringify({
          phase: 'pre_ws_connect',
          reason: 'empty_canonical_relay_device_id',
          account: idSnap.relay_user_id ?? null,
          sub: idSnap.sub ?? null,
          wrdesk_user_id: idSnap.wrdesk_user_id ?? null,
        }),
      )
      setP2PHealthCoordinationError(msg)
      return
    }

    let wsUrlForConnect = wsUrl
    let deviceIdParam = ''
    let didTrimmed = ''
    try {
      didTrimmed = canonicalDev ?? ''
      if (didTrimmed.length > 0) {
        deviceIdParam = `device_id=${encodeURIComponent(didTrimmed)}`
        logDeviceIdBinding('ws_query_built', { ws_device_id: didTrimmed })
      } else {
        console.error(
          '[DEVICE_ID_BINDING] CRITICAL: empty instance id — relay WebSocket will register as userId:default. ' +
            'If coordination_handshake_registry has a non-null device id for you, live push will miss and HTTP 202 will occur.',
        )
        logDeviceIdBinding('ws_query_empty', { ws_device_id: 'default' })
        console.warn('[Coordination] getInstanceId() returned empty — see [DEVICE_ID_BINDING] above.')
      }
    } catch (err: any) {
      console.warn('[Coordination] relayDeviceBinding failed: Error:', err?.message)
    }
    if (deviceIdParam) {
      const separator = wsUrlForConnect.includes('?') ? '&' : '?'
      wsUrlForConnect = `${wsUrlForConnect}${separator}${deviceIdParam}`
    }
    // Decision D-B: the login token goes in the Authorization header, never in the URL (relays of
    // wire contract version 3 refuse a URL token; older relays accept the header as well).
    const url = wsUrlForConnect
    console.log(
      '[RELAY_WS_LIFECYCLE] connect_begin',
      JSON.stringify({
        account: idSnap.relay_user_id ?? 'unknown',
        device_id: didTrimmed || 'default',
      }),
    )
    console.log(
      '[RELAY_IDENTITY] ws_connect',
      JSON.stringify({
        user_id: idSnap.relay_user_id,
        sub: idSnap.sub,
        wrdesk_user_id: idSnap.wrdesk_user_id,
        email: idSnap.email,
        device_id: didTrimmed || 'default',
      }),
    )
    console.log('[Coordination] Connecting to relay WebSocket:', wsUrl.replace(/\?.*/, ''))

    // A concurrent connect() may have opened a socket while this one awaited the token.
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return
    }

    return new Promise((resolve, reject) => {
      let sock: WebSocket
      try {
        sock = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
        ws = sock
      } catch (err: any) {
        setP2PHealthCoordinationError(err?.message ?? 'WebSocket connect failed')
        reject(err)
        return
      }
      const settle = { done: false }

      sock.on('open', () => {
        settle.done = true
        noteRelaySessionStarted()
        const ssoOpen = getSsoSession()
        const openSnap = relayIdentitySnapshot(ssoOpen)
        const openDev = getCanonicalRelayDeviceId()
        console.log(
          '[RELAY_WS_LIFECYCLE] connect_open',
          JSON.stringify({
            account: openSnap.relay_user_id ?? 'unknown',
            device_id: openDev ?? 'default',
          }),
        )
        console.log(
          '[RELAY_IDENTITY] connect_open',
          JSON.stringify({
            user_id: openSnap.relay_user_id,
            sub: openSnap.sub,
            wrdesk_user_id: openSnap.wrdesk_user_id,
            email: openSnap.email,
            canonical_relay_device_id: openDev ?? null,
            device_id: openDev ?? 'default',
          }),
        )
        reconnectAttempt = 0
        setP2PHealthCoordinationConnected()
        setP2PHealthCoordinationReconnectAttempts(0)
        flushAcks()
        startHeartbeat()
        _coordinationWsJsonSender = (payload) => {
          if (!ws || ws.readyState !== WebSocket.OPEN) return false
          try {
            ws.send(JSON.stringify(payload))
            return true
          } catch {
            return false
          }
        }
        console.log('[Coordination] Connected to relay WebSocket — ready to receive capsules')
        console.log('[WS-DEBUG] WebSocket state:', ws?.readyState, 'connected to:', wsUrl)
        console.log('[RELAY-WS] Connected to:', wsUrl)
        console.log('[RELAY-WS] Connection state:', ws?.readyState)
        resolve()
        const cu = normalizeCoordinationUrlForLocalDial(config.coordination_url?.trim() ?? '')
        if (cu && token?.trim()) {
          void requestCoordinationFlushQueued(cu, token, 'ws_connect')
          void import('../handshake/handshakeHealthRemoteCheck').then((m) =>
            m.runHandshakeHealthRemoteCheckAfterRelayConnect(getDb(), cu, token),
          )
        }
        const ddb = getDb()
        if (ddb) {
          void import('../internalInference/hostAiDirectBeapAdPublish').then((m) =>
            m.publishHostAiDirectBeapAdvertisementsForEligibleHost(ddb, { context: 'coordination_ws_open' }),
          )
        }
      })

      sock.on('message', (data: Buffer | string) => {
        bumpActivity()
        try {
          const text = typeof data === 'string' ? data : data.toString('utf8')
          const msg = JSON.parse(text) as { type?: string; id?: string; handshake_id?: string; capsule?: unknown }
          const capPayloadTop = msg.capsule
          const capForType =
            typeof capPayloadTop === 'object' && capPayloadTop !== null
              ? (capPayloadTop as Record<string, unknown>)
              : null
          console.log('[RELAY-WS] Received message type:', msg?.type)
          console.log(
            '[RELAY-WS] Capsule type:',
            capForType?.capsule_type ?? (msg as Record<string, unknown>)?.capsule_type ?? '(n/a)',
          )
          console.log('[RELAY-WS] Message size:', text.length)

          // First frame of a relay session: its wire contract version and build (S3.1, S3.2).
          if (msg?.type === 'relay_hello') {
            const hello = msg as { wire_contract_version?: unknown; commit?: unknown }
            if (!recordRelayWireContract(hello.wire_contract_version, hello.commit, 'ws_hello')) {
              setP2PHealthCoordinationError(relayWireContractRefusal()?.message ?? 'relay wire contract mismatch')
            }
            return
          }

          // System events (e.g. tier_changed) are no longer processed — tier/entitlement
          // updates come from /api/vault/status and auth status polling only.
          if (msg?.type === 'system_event') {
            return
          }

          if (msg?.type === 'beap_ingest_ack') {
            const ackMsg = msg as {
              handshake_id?: string
              row_id?: string
              status?: string
              reason_code?: string
              retryable?: boolean
            }
            const hid = typeof ackMsg.handshake_id === 'string' ? ackMsg.handshake_id.trim() : ''
            const rowId = typeof ackMsg.row_id === 'string' ? ackMsg.row_id.trim() : ''
            // A peer rejected one of our sealed service RPC capsules (row_id = its message_id).
            if (hid && rowId && ackMsg.status === 'error' && handleSealedServiceRpcRejection(hid, rowId, ackMsg.reason_code)) {
              return
            }
            if (hid && rowId) {
              const ackStatus = ackMsg.status === 'error' ? 'error' : 'ok'
              const reasonCode =
                typeof ackMsg.reason_code === 'string' &&
                [
                  'ok',
                  'outer_vault_inactive',
                  'inner_vault_locked',
                  'key_provider_unbound',
                  'validator_unhealthy',
                  'ledger_db_unavailable',
                ].includes(ackMsg.reason_code)
                  ? (ackMsg.reason_code as ReasonCode)
                  : undefined
              console.log(
                `[BEAP_DELIVERY] coordination_ingest_ack_received handshake=${hid} rowId=${rowId} status=${ackStatus} reason=${reasonCode ?? 'none'}`,
              )
              notifyBeapDeliveryAck(hid, rowId, {
                status: ackStatus,
                ...(reasonCode && reasonCode !== 'ok' ? { reasonCode } : {}),
                ...(ackMsg.retryable === true ? { retryable: true } : {}),
              })
            }
            return
          }

          if (
            tryHandleCoordinationP2pSignal(
              msg as Record<string, unknown>,
              typeof (msg as { id?: string }).id === 'string' ? (msg as { id: string }).id : 'unknown',
              getDb,
            )
          ) {
            return
          }

          if (msg?.type === 'capsule' && msg.id) {
            const capEarly = handshakeRoutingView(msg.capsule) ?? {}
            const ctEarly = typeof capEarly.capsule_type === 'string' ? capEarly.capsule_type : null
            const hidEarly =
              (typeof capEarly.handshake_id === 'string' && capEarly.handshake_id.trim()) ||
              (typeof msg.handshake_id === 'string' && msg.handshake_id.trim()) ||
              null
            console.log(
              '[RELAY-WS] received_queued',
              JSON.stringify({
                relay_message_id: msg.id,
                handshake_id: hidEarly,
                capsule_type: ctEarly,
                note: 'Inbound from relay (live push or drained after HTTP 202); not peer-ack until processed',
              }),
            )
            const db = getDb()
            const ssoSession = getSsoSession()
            if (!ssoSession) {
              // Not acknowledged: the relay keeps the capsule and delivers it again once this
              // device is signed in (same as relayPull). ACKing here dropped it for good.
              console.warn('[Coordination] No SSO session — capsule not processed and not acknowledged; the relay delivers it again after sign-in', msg.id)
              return
            }
            const capsuleMsg: CoordinationCapsuleMessage = {
              type: 'capsule',
              id: msg.id,
              handshake_id: msg.handshake_id,
              capsule: msg.capsule ?? msg,
            }
            console.log('[Coordination] Capsule received:', msg.id, msg.handshake_id ? `handshake=${msg.handshake_id}` : '')
            const capPayload = msg.capsule ?? msg
            const cap = handshakeRoutingView(capPayload) ?? {}
            console.log('[Coordination] Capsule payload:', JSON.stringify({
              type: msg.type,
              id: msg.id,
              capsule_type: cap?.capsule_type,
              handshake_id: cap?.handshake_id ?? msg.handshake_id,
            }))
            try {
              const hidTrace =
                (typeof cap.handshake_id === 'string' && cap.handshake_id.trim()
                  ? cap.handshake_id.trim()
                  : null) ??
                (typeof msg.handshake_id === 'string' && msg.handshake_id.trim()
                  ? msg.handshake_id.trim()
                  : null)
              if (db && hidTrace) {
                const trRec = getHandshakeRecord(db, hidTrace)
                if (trRec?.same_principal === true) {
                  let ldRecv = ''
                  try {
                    ldRecv = getInstanceId()?.trim() ?? ''
                  } catch {
                    /* non-Electron */
                  }
                  const capSdRecv =
                    typeof cap.sender_device_id === 'string' ? cap.sender_device_id.trim() : null
                  console.log(
                    '[Coordination][hs-trace]',
                    JSON.stringify({
                      trace: 'inbound_ws_receive',
                      ts: new Date().toISOString(),
                      relay_message_id: msg.id,
                      handshake_id: hidTrace,
                      same_principal: trRec.same_principal === true,
                      capsule_type:
                        typeof cap.capsule_type === 'string' ? cap.capsule_type : null,
                      sender_wrdesk_user_id:
                        typeof cap.sender_wrdesk_user_id === 'string'
                          ? cap.sender_wrdesk_user_id
                          : null,
                      local_wrdesk_user_id: ssoSession.wrdesk_user_id,
                      sender_device_id: capSdRecv,
                      local_device_id: ldRecv || null,
                      decision: 'received_enqueue_processCapsuleInternal',
                      local_role: trRec.local_role,
                    }),
                  )
                }
              }
            } catch {
              /* non-fatal */
            }
            if (ctEarly === SEALED_SERVICE_RPC_CAPSULE_TYPE) {
              tryHandleSealedServiceRpcRelayCapsule({
                relayMessageId: msg.id,
                capsule: cap,
                db,
                ssoSession,
                sendAck,
                getOidcToken,
                rejectToSender: (r) =>
                  publishBeapIngestAckOverCoordinationRelay({
                    relayId: String(msg.id),
                    handshakeId: r.handshakeId,
                    rowId: r.messageId,
                    status: 'error',
                    reasonCode: r.code,
                  }),
              }).catch((err) => {
                console.error(
                  '[Coordination] Sealed service-RPC handler failed:',
                  (err as Error)?.message ?? err,
                )
                sendAck([msg.id])
              })
              return
            }
            if (capsuleHandler) {
              capsuleHandler(capsuleMsg).catch((err) => {
                console.error('[Coordination] Custom handler failed:', err?.message)
                sendAck([msg.id])
              })
            } else {
              processCapsuleInternal(msg.id, msg.capsule ?? msg, db, ssoSession, sendAck, getOidcToken, onHandshakeUpdated)
                .catch((err) => {
                  console.error('[Coordination] processCapsuleInternal threw:', err?.message ?? err)
                })
            }
          }
        } catch (err: any) {
          console.warn('[Coordination] Message parse error:', err?.message)
        }
      })

      sock.on('close', (code: number, reason: Buffer) => {
        const reasonText = reason?.length ? reason.toString('utf8').slice(0, 120) : ''
        if (ws !== sock) {
          // A socket this client already replaced (or shut down) closed late: it must not
          // touch the current socket's state or start another connect.
          console.log('[RELAY_WS_LIFECYCLE] close_stale_socket', JSON.stringify({ code, reason: reasonText }))
          return
        }
        console.log('[RELAY_WS_LIFECYCLE] close', JSON.stringify({ code, reason: reasonText, intentional: intentionalShutdown }))
        if (!settle.done) {
          settle.done = true
          reject(new Error(`coordination_ws_closed_before_open:${code}`))
        }
        ws = null
        _coordinationWsJsonSender = null
        stopHeartbeat()
        setP2PHealthCoordinationDisconnected()
        if (intentionalShutdown) {
          intentionalShutdown = false
          console.log('[RELAY_WS_LIFECYCLE] close_after_intentional_disconnect — skip reconnect')
          return
        }
        if (!config.use_coordination || !config.coordination_enabled) return
        scheduleReconnect()
      })

      sock.on('error', (err: Error) => {
        if (ws !== sock) return
        setP2PHealthCoordinationError(err?.message ?? 'WebSocket error')
      })

      sock.on('ping', () => {
        bumpActivity()
        sock.pong()
      })

      sock.on('pong', () => {
        bumpActivity()
      })
    })
  }

  const scheduleReconnect = (): void => {
    if (reconnectTimer) return
    if (!config.use_coordination || !config.coordination_enabled) return
    const delay = getReconnectDelay(reconnectAttempt)
    reconnectAttempt++
    setP2PHealthCoordinationReconnectAttempts(reconnectAttempt)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect().catch(() => scheduleReconnect())
    }, delay)
  }

  const disconnect = (): void => {
    intentionalShutdown = true
    console.log('[RELAY_WS_LIFECYCLE] client_disconnect_intentional')
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (ackFlushTimer) {
      clearTimeout(ackFlushTimer)
      ackFlushTimer = null
    }
    if (ws) {
      try {
        ws.close()
      } catch {
        /* */
      }
      ws = null
    }
    stopHeartbeat()
    setP2PHealthCoordinationDisconnected()
  }

  return {
    connect,
    disconnect,
    isConnected: () => !!ws && ws.readyState === WebSocket.OPEN,
    onCapsule: (handler) => {
      capsuleHandler = handler
    },
    sendAck,
  }
}

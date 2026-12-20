/**
 * Handshake enforcement entry points.
 *
 * processHandshakeCapsule: Full pipeline + atomic persistence.
 * isHandshakeActive / getEffectiveTier / authorizeAction: Query helpers.
 * resolveEffectivePolicy: Policy intersection (exported from steps too).
 *
 * IMPORTANT: processHandshakeCapsule accepts ONLY ValidatedCapsule from the
 * ingestion layer. Passing CandidateCapsuleEnvelope produces a compile error.
 */

// ── Remote-capsule revoke callback (UX-3 D2 + gap-fix) ──────────────────────
// Registry lives in a separate module so tests can import it without pulling in
// all of enforcement.ts. Re-exported here for backward compat with main.ts.
export { setRemoteRevokeCallback } from './remoteRevokeCallbackRegistry'
import { getRemoteRevokeCallback } from './remoteRevokeCallbackRegistry'
// ─────────────────────────────────────────────────────────────────────────────

import type {
  VerifiedCapsuleInput,
  ReceiverPolicy,
  SSOSession,
  HandshakeRecord,
  HandshakeProcessResult,
  TierDecision,
  EffectivePolicy,
  AuthorizationResult,
  ActionType,
} from './types'
import { HandshakeState as HS, INPUT_LIMITS, ReasonCode } from './types'
import type { ValidatedCapsule } from '../ingestion/types'
import { randomUUID } from 'crypto'
import { runHandshakeVerification } from './pipeline'
import { HANDSHAKE_PIPELINE } from './steps'
import { resolveEffectivePolicyFn } from './steps/policyResolution'
import { classifyHandshakeTier } from './tierClassification'
import {
  getHandshakeRecord,
  insertHandshakeRecord,
  updateHandshakeRecord,
  getSeenCapsuleHashes,
  insertSeenCapsuleHash,
  getContextBlockVersions,
  getExistingHandshakesForLookup,
  insertAuditLogEntry,
  markContextBlocksInactiveByHandshake,
  refreshInternalHandshakePersistenceFlags,
} from './db'
import { resolveProfile } from '@repo/ingestion-core'
import { wireDeclaresSamePrincipal } from './samePrincipalWire'
import { ingestContextBlocks } from './contextIngestion'
import { indexCapsuleBlocks } from './capsuleBlockIndexer'
import { buildSuccessAuditEntry, buildDenialAuditEntry, type WireFormatMarker } from './auditLog'
import { admitInboundDelivery } from './ingressAdmission'
import { verifyInboundV4, type InboundV4Result } from './inboundV4'
import { recordHandshakeStepIssue } from './handshakeStepIssues'

/** User-facing text for an accept refused because of its privacy block (H2). */
export function acceptPrivacyRefusalMessage(detail: string): string {
  return (
    `The other side's acceptance was refused: its privacy information is not valid (${detail}). ` +
    'The handshake is not active. Ask the other side to correct their privacy information, then revoke this request and send a new one.'
  )
}
import { peerKeyColumnsFromKem, pinPeerKeys, repinPeerKemKeys, rotatePeerSigKeys, setHandshakeV4Local } from './peerKeyPins'
import { recordHandshakePrivacy, recordHandshakePrivacyBlocks } from './privacyRecord'
import { offeringKindOf } from './privacyBlock'
import { logHandshakeKeyBinding } from './keyBindingDebug'
import { getNextStateAfterInboundContextSync, missingPeerKeys, PEER_KEYS_MISSING, peerKeysMissingMessage } from './contextSyncActiveGate'
export { getNextStateAfterInboundContextSync }
import { getP2PConfig } from '../p2p/p2pConfig'
import { registerHandshakeWithRelay } from '../p2p/relaySync'
import { retryDeferredInitialContextSyncForInternalHandshake } from './contextSyncEnqueue'
import { stageInboundInitiate, completeFormationConsent, type FormationConsentRef } from './formationPipeline'
/**
 * Map ValidatedCapsule's capsule_type to the handshake layer's CapsuleType.
 * internal_draft is not a handshake capsule type — it should not reach here.
 */
function mapCapsuleTypeToHandshake(type: string): 'handshake-initiate' | 'handshake-accept' | 'handshake-refresh' | 'handshake-revoke' | 'handshake-context-sync' {
  switch (type) {
    case 'initiate': return 'handshake-initiate'
    case 'accept': return 'handshake-accept'
    case 'refresh': return 'handshake-refresh'
    case 'revoke': return 'handshake-revoke'
    case 'context_sync': return 'handshake-context-sync'
    default: throw new Error(`Cannot map capsule_type "${type}" to handshake type`)
  }
}

/**
 * Direct UPDATE so `peer_*` match the accept capsule (acceptor's public keys on initiator row).
 * Runs inside the same transaction as `updateHandshakeRecord` for accept.
 */
function forcePeerKeysFromAcceptCapsule(
  db: any,
  handshakeId: string,
  peerX25519: string | null,
  peerMlkem: string | null,
): void {
  if (peerX25519 && typeof peerX25519 === 'string' && peerX25519.trim().length > 20) {
    db.prepare(`UPDATE handshakes SET peer_x25519_public_key_b64 = ? WHERE handshake_id = ?`).run(
      peerX25519.trim(),
      handshakeId,
    )
    console.log('[HANDSHAKE-FIX] Forced peer X25519 from accept:', peerX25519.substring(0, 20))
  }
  if (peerMlkem && typeof peerMlkem === 'string' && peerMlkem.trim().length > 100) {
    db.prepare(`UPDATE handshakes SET peer_mlkem768_public_key_b64 = ? WHERE handshake_id = ?`).run(
      peerMlkem.trim(),
      handshakeId,
    )
    console.log('[HANDSHAKE-FIX] Forced peer ML-KEM from accept:', peerMlkem.substring(0, 20))
  }
}

/**
 * Extract a VerifiedCapsuleInput from a ValidatedCapsule.
 * The ValidatedCapsule carries the validated payload as a generic object;
 * we project it into the strongly-typed shape expected by the frozen pipeline.
 */
function extractVerifiedInput(validated: ValidatedCapsule): VerifiedCapsuleInput {
  const c = validated.capsule as Record<string, any>
  return {
    schema_version: c.schema_version ?? 1,
    capsule_hash: c.capsule_hash ?? '',
    context_commitment: c.context_commitment ?? null,
    nonce: c.nonce ?? '',
    senderIdentity: c.senderIdentity ?? {
      email: c.sender_email ?? '',
      iss: c.iss ?? '',
      sub: c.sub ?? c.sender_id ?? '',
      email_verified: true,
      wrdesk_user_id: c.sender_wrdesk_user_id ?? c.sender_id ?? '',
    },
    receiverIdentity: c.receiverIdentity ?? null,
    signatureValid: true,
    containerIntegrityValid: true,
    sender_wrdesk_user_id: c.sender_wrdesk_user_id ?? c.sender_id ?? '',
    sender_email: c.sender_email ?? c.senderIdentity?.email ?? '',
    receiver_id: c.receiver_id ?? '',
    receiver_email: c.receiver_email ?? '',
    capsuleType: mapCapsuleTypeToHandshake(c.capsule_type),
    handshake_id: c.handshake_id ?? '',
    seq: c.seq ?? 0,
    prev_hash: c.prev_hash,
    timestamp: c.timestamp ?? new Date().toISOString(),
    relationship_id: c.relationship_id ?? '',
    scopes: c.scopes,
    context_block_proofs: c.context_block_proofs ?? [],
    capsulePolicy: c.capsulePolicy,
    expires_at: c.expires_at,
    sharing_mode: c.sharing_mode,
    external_processing: c.external_processing ?? 'none',
    cloud_payload_mode: c.cloud_payload_mode,
    cloud_payload_bytes: c.cloud_payload_bytes,
    reciprocal_allowed: c.reciprocal_allowed ?? false,
    tierSignals: c.tierSignals ?? { plan: 'free', hardwareAttestation: null, dnsVerification: null, wrStampStatus: null },
    claimedTier: c.claimedTier,
    preview: c.preview,
    wrdesk_policy_hash: c.wrdesk_policy_hash ?? '',
    wrdesk_policy_version: c.wrdesk_policy_version ?? '',
    handshake_type: c.handshake_type ?? null,
    sender_device_id: typeof c.sender_device_id === 'string' ? c.sender_device_id : null,
    receiver_device_id: typeof c.receiver_device_id === 'string' ? c.receiver_device_id : null,
    sender_device_role: c.sender_device_role === 'host' || c.sender_device_role === 'sandbox' ? c.sender_device_role : null,
    receiver_device_role: c.receiver_device_role === 'host' || c.receiver_device_role === 'sandbox' ? c.receiver_device_role : null,
    sender_computer_name: typeof c.sender_computer_name === 'string' ? c.sender_computer_name : null,
    receiver_computer_name: typeof c.receiver_computer_name === 'string' ? c.receiver_computer_name : null,
    receiver_pairing_code:
      typeof c.receiver_pairing_code === 'string' && /^\d{6}$/.test(c.receiver_pairing_code.trim())
        ? c.receiver_pairing_code.trim()
        : null,
    p2p_auth_token:
      typeof c.p2p_auth_token === 'string' && c.p2p_auth_token.trim().length > 0
        ? c.p2p_auth_token.trim()
        : null,
  }
}

export function processHandshakeCapsule(
  db: any,
  validated: ValidatedCapsule,
  receiverPolicy: ReceiverPolicy,
  ssoSession: SSOSession,
  opts?: {
    /**
     * Phase 4 (Q1) [IX.3.1]: the consent gate. Without this, an inbound
     * initiate capsule that passes the FULL verification chain produces a
     * staged Connect offer — never a relationship row. Only the consent
     * flow (formationPipeline.prepareFormationConsent) hands one in.
     */
    formationConsent?: FormationConsentRef
  },
): HandshakeProcessResult {
  // Runtime guard: reject any input that did not pass through the Validator.
  // This catches forged objects, `as ValidatedCapsule` casts, and prototype-hacked inputs.
  if (
    !validated ||
    typeof validated !== 'object' ||
    (validated as any).__brand !== 'ValidatedCapsule' ||
    typeof (validated as any).validated_at !== 'string' ||
    typeof (validated as any).validator_version !== 'string' ||
    !(validated as any).provenance ||
    !(validated as any).capsule
  ) {
    try {
      insertAuditLogEntry(db, {
        timestamp: new Date().toISOString(),
        action: 'VALIDATION_BYPASS_ATTEMPT',
        reason_code: 'VALIDATION_BYPASS_ATTEMPT',
        metadata: { brand: (validated as any)?.__brand ?? 'missing' },
      })
    } catch { /* audit failure must not mask guard */ }
    return {
      success: false,
      reason: ReasonCode.INTERNAL_ERROR,
      failedStep: 'runtime_brand_guard',
      pipelineDurationMs: 0,
    }
  }

  const input = extractVerifiedInput(validated)
  const startTime = performance.now()

  // Stage 0: ingress admission filter [VII.2.7] — first ingress stage.
  // Control-plane capsules for a REVOKED/EXPIRED relationship die here,
  // pre-visibility, with an audit_log record. Formation capsules (no record
  // yet) are admitted; the state machine below owns them.
  const admission = admitInboundDelivery(db, {
    handshakeId: input.handshake_id,
    kind: 'handshake_capsule',
    source: validated.provenance?.source_type ?? 'unknown',
  })
  if (!admission.admitted) {
    return {
      success: false,
      reason: ReasonCode.INVALID_STATE_TRANSITION,
      failedStep: 'ingress_admission',
      pipelineDurationMs: Math.round(performance.now() - startTime),
    }
  }

  const capsuleObj = validated.capsule as Record<string, any>
  const senderPublicKey = typeof capsuleObj?.sender_public_key === 'string' ? capsuleObj.sender_public_key : ''

  const handshakeRecord = getHandshakeRecord(db, input.handshake_id)

  // Handshake v4: hybrid signature over the core, view == core, accept binding, nonce.
  const isV4 = input.schema_version === 4 || (capsuleObj && 'wire_v4' in capsuleObj)
  let v4: Extract<InboundV4Result, { ok: true }> | null = null
  if (isV4) {
    const r = verifyInboundV4(db, input, capsuleObj, handshakeRecord)
    if (!r.ok) {
      console.error('[HANDSHAKE] v4 capsule refused:', { handshake_id: input.handshake_id, capsuleType: input.capsuleType, step: r.step, detail: r.detail })
      if (r.step === 'v4_accept_privacy_block') {
        // H2: never silent — the initiator's row and detail name the cause and the next step.
        recordHandshakeStepIssue(input.handshake_id, 'accept_privacy', acceptPrivacyRefusalMessage(r.detail))
      }
      try {
        insertAuditLogEntry(db, buildDenialAuditEntry(input, r.reason, r.step, 0, 'core_v4'))
      } catch { /* audit must not mask */ }
      return {
        success: false,
        reason: r.reason,
        failedStep: r.step,
        pipelineDurationMs: Math.round(performance.now() - startTime),
      }
    }
    v4 = r
    input.v4CoreVerified = true
  }
  // Step 7e: handshake capsules exist only as signed v4 wires. The legacy capsule hash, Ed25519
  // signature, countersignature, TOFU key binding and v3 envelope checks are gone; anything else
  // is refused before the pipeline runs.
  if (!v4) {
    try {
      insertAuditLogEntry(db, buildDenialAuditEntry(input, ReasonCode.UNSUPPORTED_SCHEMA, 'v4_required', 0))
    } catch { /* audit must not mask */ }
    return {
      success: false,
      reason: ReasonCode.UNSUPPORTED_SCHEMA,
      failedStep: 'v4_required',
      pipelineDurationMs: Math.round(performance.now() - startTime),
    }
  }
  const wireFormat: WireFormatMarker = 'core_v4'

  // 1. Determine mode: create or update

  // 2. Pre-load lookups for pipeline
  const seenHashes = getSeenCapsuleHashes(db, input.handshake_id)
  const blockVersions = getContextBlockVersions(db, input.handshake_id)
  const existingHandshakes = getExistingHandshakesForLookup(db)

  // 3. Run pipeline
  const pipelineResult = runHandshakeVerification(
    HANDSHAKE_PIPELINE,
    input,
    receiverPolicy,
    ssoSession,
    handshakeRecord,
    {
      seenCapsuleHashes: seenHashes,
      contextBlockVersions: blockVersions,
      existingHandshakes,
      localUserId: ssoSession.wrdesk_user_id,
    },
  )

  const durationMs = Math.round(performance.now() - startTime)

  if (!pipelineResult.success) {
    // Log the actual error so it appears in the main process console
    console.error('[HANDSHAKE] Pipeline rejected:', {
      capsuleType: input.capsuleType,
      handshake_id: input.handshake_id,
      seq: input.seq,
      failedStep: pipelineResult.failedStep,
      reason: pipelineResult.reason,
      error: (pipelineResult as any).error?.message ?? (pipelineResult as any).error,
    })
    if ((pipelineResult as any).error) {
      console.error('[HANDSHAKE] Pipeline INTERNAL_ERROR at step:', pipelineResult.failedStep, (pipelineResult as any).error)
    }

    // Log denial
    try {
      insertAuditLogEntry(db, buildDenialAuditEntry(
        input, pipelineResult.reason, pipelineResult.failedStep, durationMs,
      ))
    } catch {
      // Audit log failure must not mask pipeline denial
    }

    return {
      success: false,
      reason: pipelineResult.reason,
      failedStep: pipelineResult.failedStep,
      pipelineDurationMs: durationMs,
    }
  }

  // 4. Build effective policy
  const effectivePolicy = resolveEffectivePolicyFn(input.capsulePolicy, receiverPolicy)
  if ('unsatisfiable' in effectivePolicy) {
    return {
      success: false,
      reason: effectivePolicy.reason,
      failedStep: 'resolve_effective_policy',
      pipelineDurationMs: durationMs,
    }
  }

  const tierDecision = pipelineResult.context.tierDecision!

  // 4b. Phase 4 (Q1) [IX.3.1 rules 1–4]: inbound initiate WITHOUT a consent
  // event → Connect-offer staging store, NOT the relationship store. The
  // full verification chain above has passed; a failed chain already
  // returned (audit-logged) and therefore no offer is ever reachable for
  // it. Context blocks land only after consent (pre-visibility).
  if (input.capsuleType === 'handshake-initiate' && !opts?.formationConsent) {
    const staging = stageInboundInitiate({
      handshake_id: input.handshake_id,
      capsule: capsuleObj,
      capsule_hash: input.capsule_hash,
      sender_email: input.senderIdentity?.email ?? null,
      sender_iss: input.senderIdentity?.iss ?? null,
      sender_sub: input.senderIdentity?.sub ?? null,
      sender_wrdesk_user_id: input.sender_wrdesk_user_id ?? null,
      receiver_email: input.receiver_email ?? null,
      source_type: validated.provenance?.source_type ?? 'api',
    })
    if (!staging.staged && staging.reason !== 'duplicate') {
      return {
        success: false,
        reason: ReasonCode.INTERNAL_ERROR,
        failedStep: 'connect_offer_staging',
        detail: staging.reason,
        pipelineDurationMs: Math.round(performance.now() - startTime),
      }
    }
    return {
      success: true,
      staged: true,
      offerId: staging.offerId!,
      handshakeRecord: null,
      blocksStored: 0,
      tierDecision,
      pipelineDurationMs: Math.round(performance.now() - startTime),
    }
  }

  // 5. Compute record mutations
  let record: HandshakeRecord
  let blocksStored = 0

  // 6. Atomic transaction: all mutations in a single BEGIN IMMEDIATE
  //    Context ingestion is a HARD GATE: if ingestion fails (commitment
  //    mismatch, SQLite error, etc.), the entire transaction rolls back
  //    and the handshake does NOT transition to active.
  const senderP2PEndpoint: string | null =
    (typeof capsuleObj?.p2p_endpoint === 'string' && capsuleObj.p2p_endpoint.trim().length > 0)
      ? capsuleObj.p2p_endpoint.trim()
      : null
  const senderP2PAuthToken: string | null =
    (typeof capsuleObj?.p2p_auth_token === 'string' && capsuleObj.p2p_auth_token.trim().length > 0)
      ? capsuleObj.p2p_auth_token.trim()
      : null

  // The sender's X25519 and ML-KEM-768 public keys arrive only as the verified core's kem_keys
  // (first contact: initiate and accept). The flat sender_x25519_public_key_b64 /
  // sender_mlkem768_public_key_b64 fields are not part of a v4 core, so they are never read here.
  // Own capsules (v4.own: the acceptor ingesting the accept it sent) carry this side's keys: not peer keys.
  let senderX25519: string | null = null
  let senderMlkem768: string | null = null
  if ((input.capsuleType === 'handshake-initiate' || input.capsuleType === 'handshake-accept') && v4?.peerKeys && !v4.own) {
    const cols = peerKeyColumnsFromKem(v4.peerKeys.kem_keys)
    senderX25519 = cols.peer_x25519_public_key_b64
    senderMlkem768 = cols.peer_mlkem768_public_key_b64
  }
  if (input.capsuleType === 'handshake-initiate' || input.capsuleType === 'handshake-accept') {
    console.log('[HANDSHAKE-KEYS-RECV] Peer keys from the verified core:', {
      handshake_id: input.handshake_id,
      capsuleType: input.capsuleType,
      own: v4?.own === true,
      x25519: senderX25519 ? 'present' : 'absent',
      mlkem768: senderMlkem768 ? 'present' : 'absent',
    })
  }

  const tx = db.transaction(() => {
    if (input.capsuleType === 'handshake-initiate') {
      // Only reachable behind the consent gate (4b staged everything else).
      record = buildInitiateRecord(input, ssoSession, tierDecision, effectivePolicy, senderP2PEndpoint, senderP2PAuthToken, senderPublicKey, senderX25519, senderMlkem768)
      const formationMeta = opts?.formationConsent?.formation
      if (formationMeta) {
        // Same-principal admission is a PROFILE-REGISTRY parameter (Q9) —
        // the legacy row column is written FROM the profile record at this
        // single persistence boundary (replaces the deleted force-internal
        // UPDATE in the .beap import dialect).
        const profileRes = resolveProfile(formationMeta.profile_id, formationMeta.profile_version)
        if (profileRes.ok && profileRes.record.same_principal && record.same_principal !== true) {
          record = { ...record, same_principal: true }
        }
      }
      const missingOnInitiate = missingPeerKeys(record)
      if (missingOnInitiate.length > 0) {
        throw new Error(`${PEER_KEYS_MISSING}: initiate carries no ${missingOnInitiate.join(', ')} key`)
      }
      insertHandshakeRecord(db, record, formationMeta)
      if (v4) {
        if (!v4.peerKeys || pinPeerKeys(db, record.handshake_id, v4.peerKeys) !== 'pinned') {
          throw new Error('V4_PIN_FAILED: initiate key sets could not be pinned')
        }
        setHandshakeV4Local(db, record.handshake_id, { initiate_core_hash: v4.coreHash })
        // Privacy values of the verified initiate this side consented to (signed core only).
        recordHandshakePrivacy(db, record.handshake_id, capsuleObj?.wire_v4?.core?.privacy)
        recordHandshakePrivacyBlocks(db, record.handshake_id, {
          offering_kind: offeringKindOf(capsuleObj?.wire_v4?.core),
          initiator_block: capsuleObj?.wire_v4?.core?.privacy,
        })
      }
      if (formationMeta) {
        const profileRes = resolveProfile(formationMeta.profile_id, formationMeta.profile_version)
        if (profileRes.ok && profileRes.record.same_principal) {
          try { refreshInternalHandshakePersistenceFlags(db, record.handshake_id) } catch { /* flags refresh is best-effort */ }
        }
      }
    } else if (input.capsuleType === 'handshake-accept') {
      record = buildAcceptRecord(handshakeRecord!, input, ssoSession, tierDecision, effectivePolicy, senderP2PEndpoint, senderP2PAuthToken, senderPublicKey, senderX25519, senderMlkem768)
      if (v4 && handshakeRecord!.local_role === 'acceptor') {
        // v4 chains are per sender: on the acceptor, the received chain stays at the initiate.
        record = { ...record, last_capsule_hash_received: handshakeRecord!.last_capsule_hash_received }
      }
      // Either row must hold both peer keys from here on: the initiator from this accept, the
      // acceptor from the initiate it consented to. Without them the handshake is refused now.
      const missingOnAccept = missingPeerKeys(record)
      if (missingOnAccept.length > 0) {
        throw new Error(`${PEER_KEYS_MISSING}: after accept the ${record.local_role} row lacks ${missingOnAccept.join(', ')}`)
      }
      updateHandshakeRecord(db, record)
      // H2: the acceptor's block, verified in verifyInboundV4 (signed accept core only). Kept on
      // both rows: the initiator's (received accept) and the acceptor's (its own accept).
      if (v4) {
        recordHandshakePrivacyBlocks(db, record.handshake_id, { acceptor_block: capsuleObj?.wire_v4?.core?.privacy })
      }
      if (v4 && !v4.own) {
        const pin = v4.peerKeys ? pinPeerKeys(db, input.handshake_id, v4.peerKeys) : 'conflict'
        if (pin !== 'pinned' && pin !== 'same') throw new Error(`V4_PIN_FAILED: accept key sets (${pin})`)
      }
      // Only the initiator's DB row should force peer_* from the accept capsule (acceptor's pub keys).
      // On the acceptor, peer_* must remain the initiator's keys — never run the UPDATE with acceptor sender material.
      if (handshakeRecord!.local_role === 'initiator') {
        forcePeerKeysFromAcceptCapsule(db, input.handshake_id, senderX25519, senderMlkem768)
      }
    } else if (input.capsuleType === 'handshake-refresh') {
      record = buildRefreshRecord(handshakeRecord!, input, tierDecision)
      updateHandshakeRecord(db, record)
      // Handshake v4 rotation (design 3.3): verified by the pinned key, and for a signing-key
      // rotation also by the next key (sig_next). Re-pinned in this transaction.
      if (v4?.nextSig) {
        if (!v4.pinnedSigKid || !rotatePeerSigKeys(db, input.handshake_id, v4.pinnedSigKid, v4.nextSig)) {
          throw new Error('V4_ROTATION_FAILED: signer key set could not be re-pinned')
        }
      }
      if (v4?.newKem) repinPeerKemKeys(db, input.handshake_id, v4.newKem)
    } else if (input.capsuleType === 'handshake-context-sync') {
      // context-sync updates seq/hash like refresh; context_blocks ingested below
      console.log('[HANDSHAKE] context_sync processing:', {
        handshake_id: input.handshake_id,
        incoming_seq: input.seq,
        state_before: handshakeRecord?.state,
        context_sync_pending: (handshakeRecord as any)?.context_sync_pending,
        last_seq_sent: handshakeRecord?.last_seq_sent,
        last_seq_received: handshakeRecord?.last_seq_received,
        last_capsule_hash_received: handshakeRecord?.last_capsule_hash_received,
        incoming_prev_hash: (capsuleObj as any)?.prev_hash,
      })
      const stateBeforeContextSync = handshakeRecord!.state
      record = buildContextSyncRecord(handshakeRecord!, input)
      console.log(
        '[HANDSHAKE] context_sync result state:',
        record.state,
        'ownDurableContextSync=',
        (handshakeRecord as any)?.last_seq_sent >= 1,
        'last_seq_sent=',
        (handshakeRecord as any)?.last_seq_sent,
      )
      updateHandshakeRecord(db, record)
      if (stateBeforeContextSync !== HS.ACTIVE && record.state === HS.ACTIVE) {
        const hid = input.handshake_id
        const activeRecord = record
        queueMicrotask(() => {
          void import('../internalInference/p2pEndpointRepair')
            .then((m) => m.runP2pEndpointRepairAfterInternalHandshakeActive(db, hid))
            .catch(() => {})
        })
        // Prompt 4: auto-wire linked topology so resolveIngestionOwnership() flips
        // immediately when this handshake becomes ACTIVE. Runs async/fire-and-forget
        // so a wiring error never blocks the state transition.
        queueMicrotask(() => {
          void import('./topologyAutoWire')
            .then((m) => m.autoWireTopologyForHandshake(activeRecord, { db }))
            .catch((err) => {
              console.error('[TOPOLOGY_AUTO_WIRE] autoWireTopologyForHandshake failed:', err?.message)
            })
        })
      }
    } else if (input.capsuleType === 'handshake-revoke') {
      record = buildRevokeRecord(handshakeRecord!, input)
      updateHandshakeRecord(db, record)
      markContextBlocksInactiveByHandshake(db, input.handshake_id)
      // Gap-fix (remote-capsule revoke must unwind topology):
      // Remove the topology auto-wire entry so resolveIngestionOwnership() reverts
      // to host-owned immediately — same as the local-user path in revocation.ts:99-105.
      // Logged loudly on failure (silent mail stop is the impact) but never blocks processing.
      // UX-3 callback fires inside .then() so it runs only after successful removal.
      {
        const prevRecord = handshakeRecord!
        const localDeviceRole: 'host' | 'sandbox' | null =
          prevRecord.local_role === 'initiator'
            ? (prevRecord.initiator_device_role ?? null)
            : (prevRecord.acceptor_device_role ?? null)
        const capturedHsId = input.handshake_id
        queueMicrotask(() => {
          void import('./topologyAutoWire')
            .then(({ removeTopologyForHandshake }) => {
              removeTopologyForHandshake(capturedHsId)
              console.log(
                `[TOPOLOGY_AUTO_WIRE] removeTopologyForHandshake (remote-capsule revoke) handshakeId=${capturedHsId}`,
              )
              // UX-3: notify main.ts to push the role-appropriate banner/hint.
              try { getRemoteRevokeCallback()?.(capturedHsId, localDeviceRole) } catch { /* never block */ }
            })
            .catch((err: any) => {
              console.error(
                '[TOPOLOGY_AUTO_WIRE] removeTopologyForHandshake (remote-capsule revoke) failed:',
                err?.message,
              )
            })
        })
      }
    } else {
      throw new Error(`Unknown capsuleType: ${input.capsuleType}`)
    }

    // Context block ingestion — mandatory hard gate.
    // For accept/refresh/initiate: if context_blocks are present, they MUST
    // be ingested successfully. Failure throws, which rolls back the entire
    // transaction (including state transitions).
    const rawContextBlocks = capsuleObj?.context_blocks
    const capsuleContextCommitment = capsuleObj?.context_commitment ?? null

    // Edge case: stored commitment exists but capsule has no context_blocks → REJECT
    // Note: context_sync is excluded — it is the delivery mechanism itself and may send
    // empty blocks if all were filtered by policy or not yet available.
    if (input.capsuleType === 'handshake-refresh') {
      const existing = handshakeRecord!
      const senderId = input.sender_wrdesk_user_id
      const isInitiator = senderId === existing.initiator.wrdesk_user_id
      const storedCommitment = isInitiator ? existing.initiator_context_commitment : existing.acceptor_context_commitment
      const hasBlocks = Array.isArray(rawContextBlocks) && rawContextBlocks.length > 0
      if (storedCommitment !== null && !hasBlocks) {
        console.warn('[HANDSHAKE] CONTEXT_COMMITMENT_MISMATCH', {
          handshake_id: input.handshake_id,
          sender_role: isInitiator ? 'initiator' : 'acceptor',
          failure_type: 'stored_commitment_exists_but_capsule_has_no_blocks',
        })
        throw new Error('CONTEXT_COMMITMENT_MISMATCH: stored commitment exists but capsule has no context_blocks')
      }
    }

    if (Array.isArray(rawContextBlocks) && rawContextBlocks.length > 0) {
      // DB comparison: verify capsule's context_commitment matches what the sender
      // originally promised during handshake (initiate/accept). Prevents attacker
      // from sending different context_blocks with a freshly computed valid
      // context_commitment — both internally consistent but not what was promised.
      // Skip for initiate/accept (creating the stored value) and context_sync
      // (context_sync is the delivery vehicle; blocks may differ from the initiate
      // commitment due to policy filtering — commitment is verified block-by-block).
      if (input.capsuleType === 'handshake-refresh') {
        const existing = handshakeRecord!
        const senderId = input.sender_wrdesk_user_id
        const isInitiator = senderId === existing.initiator.wrdesk_user_id
        const senderRole = isInitiator ? 'initiator' : 'acceptor'
        const storedCommitment = isInitiator
          ? existing.initiator_context_commitment
          : existing.acceptor_context_commitment

        if (storedCommitment === null) {
          console.warn('[HANDSHAKE] CONTEXT_COMMITMENT_MISMATCH', {
            handshake_id: input.handshake_id,
            sender_role: senderRole,
            failure_type: 'stored_commitment_null_but_capsule_has_blocks',
          })
          throw new Error('CONTEXT_COMMITMENT_MISMATCH: stored commitment is null but capsule carries context_blocks')
        }
        if (capsuleContextCommitment !== storedCommitment) {
          console.warn('[HANDSHAKE] CONTEXT_COMMITMENT_MISMATCH', {
            handshake_id: input.handshake_id,
            sender_role: senderRole,
            failure_type: 'commitment_mismatch',
          })
          throw new Error('CONTEXT_COMMITMENT_MISMATCH: capsule context_commitment does not match stored handshake commitment')
        }
      }

      const ingestionResult = ingestContextBlocks(db, {
        handshake_id: input.handshake_id,
        relationship_id: input.relationship_id,
        context_commitment: capsuleContextCommitment,
        context_blocks: rawContextBlocks,
        publisher_id: input.sender_wrdesk_user_id,
      })
      blocksStored = ingestionResult.inserted
    } else {
      const proofs = input.context_block_proofs ?? []
      blocksStored = proofs.length
    }

    // Dedup hash
    insertSeenCapsuleHash(db, input.handshake_id, input.capsule_hash)

    // Audit log
    insertAuditLogEntry(db, buildSuccessAuditEntry(input, record!, durationMs, blocksStored, wireFormat))
  })

  try {
    tx()
    if (input.capsuleType === 'handshake-accept') {
      const r = getHandshakeRecord(db, input.handshake_id)
      if (r?.same_principal === true && r.local_role === 'initiator' && r.state === HS.ACCEPTED) {
        scheduleInternalInitiatorPostAcceptCoordinationRepair(db, input.handshake_id, ssoSession)
      }
    }
    // Index blocks into capsule_blocks for query-time search (no parsing at query).
    // Fire-and-forget: indexing runs after commit; failures are logged, not surfaced.
    if (blocksStored > 0) {
      const vs = (globalThis as any).__og_vault_service_ref as { getEmbeddingService?: () => any } | undefined
      const embeddingService = vs?.getEmbeddingService?.()
      if (embeddingService) {
        indexCapsuleBlocks(db, input.handshake_id, input.relationship_id, embeddingService)
          .then((r) => {
            if (r.indexed > 0) console.log('[HANDSHAKE] capsule_blocks indexed:', r.indexed, 'handshake=', input.handshake_id)
          })
          .catch((err) => console.warn('[HANDSHAKE] capsule_blocks indexing failed:', err?.message ?? err))
      }
    }
  } catch (txErr: any) {
    const errMsg: string = txErr?.message ?? String(txErr)
    console.error('[HANDSHAKE] atomic_transaction error:', errMsg, txErr)

    if (errMsg.startsWith(PEER_KEYS_MISSING)) {
      const missing = errMsg.match(/(x25519|mlkem768)/g) ?? ['x25519', 'mlkem768']
      recordHandshakeStepIssue(input.handshake_id, 'peer_keys', peerKeysMissingMessage([...new Set(missing)]))
      try {
        insertAuditLogEntry(db, buildDenialAuditEntry(input, ReasonCode.INTERNAL_ERROR, 'peer_keys', durationMs))
      } catch { /* audit must not mask */ }
      return {
        success: false,
        reason: ReasonCode.INTERNAL_ERROR,
        failedStep: 'peer_keys',
        detail: errMsg,
        pipelineDurationMs: durationMs,
      }
    }

    const isCommitmentMismatch = errMsg.includes('CONTEXT_COMMITMENT_MISMATCH')
    const isIngestionFailure = errMsg.includes('Context commitment') ||
      errMsg.includes('context_commitment') || isCommitmentMismatch

    try {
      insertAuditLogEntry(db, buildDenialAuditEntry(
        input,
        isCommitmentMismatch ? ReasonCode.CONTEXT_COMMITMENT_MISMATCH : (isIngestionFailure ? ReasonCode.CONTEXT_HASH_MISMATCH : ReasonCode.INTERNAL_ERROR),
        isIngestionFailure ? 'context_ingestion' : 'atomic_transaction',
        durationMs,
      ))
    } catch { /* audit must not mask */ }

    return {
      success: false,
      reason: isCommitmentMismatch ? ReasonCode.CONTEXT_COMMITMENT_MISMATCH : (isIngestionFailure ? ReasonCode.CONTEXT_HASH_MISMATCH : ReasonCode.INTERNAL_ERROR),
      failedStep: isIngestionFailure ? 'context_ingestion' : 'atomic_transaction',
      detail: errMsg,
      pipelineDurationMs: durationMs,
    }
  }

  // Consent-gated formation committed — consume the staged offer.
  if (opts?.formationConsent) {
    try {
      completeFormationConsent(opts.formationConsent)
    } catch (e: any) {
      console.warn('[CONNECT_OFFER] completeFormationConsent failed (record committed):', e?.message)
    }
  }

  return {
    success: true,
    handshakeRecord: record!,
    blocksStored,
    tierDecision,
    pipelineDurationMs: durationMs,
  }
}

// ── Query Helpers ──

export function isHandshakeActive(db: any, handshakeId: string, now: Date): boolean {
  const record = getHandshakeRecord(db, handshakeId)
  if (!record) return false
  if (record.state !== HS.ACTIVE) return false
  return true
}

/**
 * Explains why a handshake is not eligible for operations that require isHandshakeActive.
 * Does not change isHandshakeActive semantics — use for user-facing diagnostics only.
 */
export function diagnoseHandshakeInactive(
  db: any,
  handshakeId: string,
  now: Date,
): { active: true } | { active: false; reason: string } {
  const record = getHandshakeRecord(db, handshakeId)
  if (!record) return { active: false, reason: 'Handshake not found' }
  if (record.state !== HS.ACTIVE) {
    return { active: false, reason: `Handshake is in state '${record.state}', expected 'ACTIVE'` }
  }
  // An established handshake never lapses by time: it stays ACTIVE until one side
  // revokes it (db.ts v52, "trust no longer time-bound"). expires_at bounds only a
  // pending request (see isPendingRequestExpired) and is not checked here.
  void now
  return { active: true }
}

export function getEffectiveTier(
  db: any,
  handshakeId: string,
  currentSSOSession: SSOSession,
): TierDecision | null {
  const record = getHandshakeRecord(db, handshakeId)
  if (!record) return null

  return classifyHandshakeTier({
    plan: currentSSOSession.plan,
    hardwareAttestation: currentSSOSession.currentHardwareAttestation,
    dnsVerification: currentSSOSession.currentDnsVerification,
    wrStampStatus: currentSSOSession.currentWrStampStatus,
  })
}

export function authorizeAction(
  db: any,
  handshakeId: string,
  actionType: ActionType,
  requestedScopes: string[],
  now: Date,
): AuthorizationResult {
  const record = getHandshakeRecord(db, handshakeId)
  if (!record) return { allowed: false, reason: ReasonCode.HANDSHAKE_NOT_FOUND }
  if (record.state !== HS.ACTIVE) return { allowed: false, reason: ReasonCode.INVALID_STATE_TRANSITION }

  // Sharing mode enforcement for write-context
  if (actionType === 'write-context') {
    if (record.sharing_mode === 'receive-only' && record.local_role === 'acceptor') {
      return { allowed: false, reason: ReasonCode.SHARING_MODE_VIOLATION }
    }
  }

  // Scope check
  const policy = record.effective_policy
  if (!policy.allowedScopes.includes('*')) {
    for (const scope of requestedScopes) {
      if (!policy.allowedScopes.includes(scope)) {
        return { allowed: false, reason: ReasonCode.SCOPE_ESCALATION }
      }
    }
  }

  // Cloud escalation check
  if (actionType === 'cloud-escalation' && !policy.allowsCloudEscalation) {
    return { allowed: false, reason: ReasonCode.CLOUD_PROCESSING_DENIED }
  }

  // Export check
  if (actionType === 'export-context' && !policy.allowsExport) {
    return { allowed: false, reason: ReasonCode.POLICY_VIOLATION }
  }

  return { allowed: true, reason: ReasonCode.OK }
}

export { resolveEffectivePolicyFn as resolveEffectivePolicy }

// ── Record Builders (internal) ──

/** Use capsule expires_at only if it is in the future; otherwise default to PENDING_TIMEOUT. Prevents "expired" on import when capsule has stale expires_at. */
function resolveExpiresAt(capsuleExpiresAt: string | undefined): string {
  if (!capsuleExpiresAt) return new Date(Date.now() + INPUT_LIMITS.PENDING_TIMEOUT_MS).toISOString()
  const parsed = Date.parse(capsuleExpiresAt)
  if (isNaN(parsed) || parsed <= Date.now()) return new Date(Date.now() + INPUT_LIMITS.PENDING_TIMEOUT_MS).toISOString()
  return capsuleExpiresAt
}

function buildInitiateRecord(
  input: VerifiedCapsuleInput,
  _ssoSession: SSOSession,
  tierDecision: TierDecision,
  effectivePolicy: EffectivePolicy,
  p2pEndpoint: string | null,
  counterpartyP2PToken: string | null,
  senderPublicKey: string,
  senderX25519: string | null,
  senderMlkem768: string | null,
): HandshakeRecord {
  const newCounterparty = senderPublicKey || null
  logHandshakeKeyBinding({
    source_function: 'buildInitiateRecord',
    handshake_id: input.handshake_id,
    local_role: 'acceptor',
    capsule_type: 'initiate',
    old_counterparty: null,
    new_counterparty: newCounterparty,
    sender_public_key: senderPublicKey,
    record: null,
  })
  return {
    handshake_id: input.handshake_id,
    relationship_id: input.relationship_id,
    state: HS.PENDING_REVIEW,
    initiator: {
      email: input.senderIdentity.email,
      wrdesk_user_id: input.sender_wrdesk_user_id,
      iss: input.senderIdentity.iss,
      sub: input.senderIdentity.sub,
    },
    acceptor: null,
    local_role: 'acceptor',
    sharing_mode: null,
    reciprocal_allowed: input.reciprocal_allowed,
    tier_snapshot: tierDecision,
    current_tier_signals: input.tierSignals,
    last_seq_sent: 0,
    last_seq_received: 0,
    last_capsule_hash_sent: '',
    last_capsule_hash_received: input.capsule_hash,
    effective_policy: effectivePolicy,
    external_processing: input.external_processing,
    created_at: new Date().toISOString(),
    activated_at: null,
    expires_at: resolveExpiresAt(input.expires_at),
    revoked_at: null,
    revocation_source: null,
    initiator_wrdesk_policy_hash: input.wrdesk_policy_hash,
    initiator_wrdesk_policy_version: input.wrdesk_policy_version,
    acceptor_wrdesk_policy_hash: null,
    acceptor_wrdesk_policy_version: null,
    initiator_context_commitment: input.context_commitment ?? null,
    acceptor_context_commitment: null,
    p2p_endpoint: p2pEndpoint,
    local_p2p_auth_token: randomUUID(),
    counterparty_p2p_token: counterpartyP2PToken,
    counterparty_public_key: newCounterparty,
    peer_x25519_public_key_b64: senderX25519,
    peer_mlkem768_public_key_b64: senderMlkem768,
    receiver_email: input.receiver_email || null,
    ...(wireDeclaresSamePrincipal(input)
      ? {
          same_principal: true,
          initiator_coordination_device_id: input.sender_device_id?.trim() || null,
          acceptor_coordination_device_id: input.receiver_device_id?.trim() || null,
          initiator_device_name: input.sender_computer_name?.trim() || null,
          acceptor_device_name: input.receiver_computer_name?.trim() || null,
          initiator_device_role: input.sender_device_role ?? null,
          acceptor_device_role: input.receiver_device_role ?? null,
          internal_peer_device_id: input.receiver_device_id?.trim() || null,
          internal_peer_device_role: input.receiver_device_role ?? null,
          internal_peer_computer_name: input.receiver_computer_name?.trim() || null,
          // Pairing-code initiate carries `receiver_pairing_code` on the wire as the
          // sole peer identifier. Persist it here so the AcceptHandshakeModal /
          // handshake.accept comparison works regardless of which ingestion path
          // (file-import vs coordination-relay) created the record.
          internal_peer_pairing_code:
            typeof input.receiver_pairing_code === 'string' && /^\d{6}$/.test(input.receiver_pairing_code.trim())
              ? input.receiver_pairing_code.trim()
              : null,
        }
      : {}),
  }
}

function buildAcceptRecord(
  existing: HandshakeRecord,
  input: VerifiedCapsuleInput,
  _ssoSession: SSOSession,
  _tierDecision: TierDecision,
  effectivePolicy: EffectivePolicy,
  p2pEndpoint: string | null,
  counterpartyP2PToken: string | null,
  senderPublicKey: string,
  senderX25519: string | null,
  senderMlkem768: string | null,
): HandshakeRecord {
  // Accept capsule `sender_*` wire keys are the ACCEPTOR's handshake public keys.
  // - Initiator row: peer_* MUST become those keys (counterparty is the acceptor).
  // - Acceptor row: peer_* MUST stay the INITIATOR's keys from the initiate capsule.
  //   Self-processing the accept capsule would wrongly set peer_* to our own public keys
  //   (same as local_*), so qBEAP encrypt-to-peer uses the wrong recipient keys.
  // Internal (same-principal, device-routed) handshakes use the same rule: role distinguishes
  // devices, not wrdesk_user_id — initiator device ingesting accept updates peer to the other device.
  const shouldUpdatePeerFromAcceptCapsule = existing.local_role === 'initiator'

  console.log('[HANDSHAKE-ACCEPT-PROCESS] Accept capsule peer key update:', {
    handshakeId: existing.handshake_id,
    localRole: existing.local_role,
    shouldUpdatePeerFromAcceptCapsule,
    senderX25519: senderX25519?.substring(0, 20) || 'NULL',
    senderMlkem768: senderMlkem768?.substring(0, 20) || 'NULL',
    existingPeerX25519: existing.peer_x25519_public_key_b64?.substring(0, 20) || 'NULL',
    existingPeerMlkem: existing.peer_mlkem768_public_key_b64?.substring(0, 20) || 'NULL',
  })

  // counterparty_public_key = remote party's Ed25519 signing key (inbound verify expects this).
  // Accept capsule `sender_public_key` is the ACCEPTOR's key — use it only on the initiator row
  // to store the acceptor. On the acceptor row, `senderPublicKey` is our own; never use it here.
  const existingCp = existing.counterparty_public_key?.trim() ?? ''
  const newCounterpartyAccept: string | null =
    existing.local_role === 'initiator'
      ? (existingCp.length > 0 ? existing.counterparty_public_key!.trim() : senderPublicKey)
      : (existingCp.length > 0 ? existing.counterparty_public_key!.trim() : null)
  logHandshakeKeyBinding({
    source_function: 'buildAcceptRecord',
    handshake_id: existing.handshake_id,
    local_role: existing.local_role,
    capsule_type: 'accept',
    old_counterparty: existing.counterparty_public_key,
    new_counterparty: newCounterpartyAccept,
    sender_public_key: senderPublicKey,
    record: existing,
  })

  const next: HandshakeRecord = {
    ...existing,
    state: HS.ACCEPTED,  // ACTIVE only after context roundtrip (see buildContextSyncRecord)
    acceptor: {
      email: input.senderIdentity.email,
      wrdesk_user_id: input.sender_wrdesk_user_id,
      iss: input.senderIdentity.iss,
      sub: input.senderIdentity.sub,
    },
    sharing_mode: input.sharing_mode!,
    tier_snapshot: existing.tier_snapshot,
    current_tier_signals: input.tierSignals,
    last_seq_received: 0,
    last_capsule_hash_received: input.capsule_hash,
    effective_policy: effectivePolicy,
    external_processing: effectivePolicy.effectiveExternalProcessing,
    activated_at: new Date().toISOString(),
    expires_at: resolveExpiresAt((input.expires_at ?? existing.expires_at) ?? undefined),
    acceptor_wrdesk_policy_hash: input.wrdesk_policy_hash,
    acceptor_wrdesk_policy_version: input.wrdesk_policy_version,
    acceptor_context_commitment: input.context_commitment ?? null,
    p2p_endpoint: existing.p2p_endpoint ?? p2pEndpoint,
    counterparty_p2p_token:
      existing.local_role === 'initiator'
        ? (counterpartyP2PToken ?? existing.counterparty_p2p_token)
        : existing.counterparty_p2p_token,
    local_p2p_auth_token:
      existing.local_role === 'acceptor'
        ? (counterpartyP2PToken?.trim() || existing.local_p2p_auth_token || randomUUID())
        : existing.local_p2p_auth_token,
    // Acceptor: counterparty stays the initiator's key from initiate; never the local acceptor sender key.
    // Initiator: set to acceptor's key from this capsule when not already stored.
    counterparty_public_key: newCounterpartyAccept,
    peer_x25519_public_key_b64: shouldUpdatePeerFromAcceptCapsule
      ? (senderX25519 ?? existing.peer_x25519_public_key_b64 ?? null)
      : (existing.peer_x25519_public_key_b64 ?? null),
    peer_mlkem768_public_key_b64: shouldUpdatePeerFromAcceptCapsule
      ? (senderMlkem768 ?? existing.peer_mlkem768_public_key_b64 ?? null)
      : (existing.peer_mlkem768_public_key_b64 ?? null),
  }

  if (existing.same_principal === true && existing.local_role === 'initiator') {
    // Initiator row: on internal accept, wire `sender_*` is the acceptor’s coordination identity.
    const acceptorDev = input.sender_device_id?.trim() || undefined
    const acceptorRole = input.sender_device_role ?? undefined
    const acceptorName = input.sender_computer_name?.trim() || undefined
    return {
      ...next,
      // Fields: acceptor coordination endpoint + `finalizeInternalHandshakePersistence` → internal_coordination_identity_complete
      acceptor_coordination_device_id: acceptorDev ?? next.acceptor_coordination_device_id ?? null,
      acceptor_device_role: acceptorRole ?? next.acceptor_device_role ?? null,
      acceptor_device_name: acceptorName ?? next.acceptor_device_name ?? null,
      internal_peer_device_id: acceptorDev ?? next.internal_peer_device_id ?? null,
      internal_peer_device_role: acceptorRole ?? next.internal_peer_device_role ?? null,
      internal_peer_computer_name: acceptorName ?? next.internal_peer_computer_name ?? null,
    }
  }
  return next
}

/**
 * After initiator ingests an internal accept, coordination routing may be complete and relay
 * may need a second register-handshake (acceptor device id was unknown at initiate). Fire-and-forget
 * to avoid static import of ipc (ipc imports enforcement for authorize). Then retry deferred
 * initial context_sync.
 */
function scheduleInternalInitiatorPostAcceptCoordinationRepair(
  db: any,
  handshakeId: string,
  ssoSession: SSOSession,
): void {
  setImmediate(() => {
    void (async () => {
      try {
        const ipc = await import('./ipc')
        const getToken = () => ipc.getCoordinationOidcToken()
        const rec = getHandshakeRecord(db, handshakeId)
        if (!rec) return
        if (rec.same_principal !== true || rec.local_role !== 'initiator' || rec.state !== HS.ACCEPTED) {
          return
        }
        if (!rec.acceptor) {
          return
        }

        const cfg = getP2PConfig(db)
        if (
          cfg.relay_mode !== 'disabled' &&
          cfg.use_coordination &&
          rec.internal_coordination_identity_complete === true
        ) {
          const iid = rec.initiator_coordination_device_id?.trim() ?? ''
          const aid = rec.acceptor_coordination_device_id?.trim() ?? ''
          if (iid && aid) {
            const reg = await registerHandshakeWithRelay(
              db,
              handshakeId,
              '',
              rec.acceptor.email ?? rec.initiator.email,
              getToken,
              {
                initiator_user_id: ssoSession.sub,
                acceptor_user_id: ssoSession.sub,
                initiator_email: rec.initiator.email,
                acceptor_email: rec.acceptor.email,
                initiator_device_id: iid,
                acceptor_device_id: aid,
                same_principal: true,
              },
            )
            if (!reg.success) {
              console.warn('[HANDSHAKE] Post-accept relay re-register (initiator, repair):', reg.error, handshakeId)
            }
          }
        }

        const session = ipc.getCurrentSession() ?? ssoSession
        // Exact retry: deferred initial context_sync (e.g. INTERNAL_RELAY_ENDPOINTS_INCOMPLETE) for this id only
        retryDeferredInitialContextSyncForInternalHandshake(db, handshakeId, session, getToken)
      } catch (e: any) {
        console.warn('[HANDSHAKE] scheduleInternalInitiatorPostAcceptCoordinationRepair:', e?.message ?? e)
      }
    })()
  })
}

/** When the peer sends refresh/context_sync/revoke with `p2p_auth_token`, store it as our counterparty bearer. */
function inboundPeerP2pAuthTokenUpdate(existing: HandshakeRecord, input: VerifiedCapsuleInput): string | null {
  const tok = input.p2p_auth_token?.trim()
  if (!tok) return null
  if (existing.same_principal === true) {
    const senderDev = input.sender_device_id?.trim() ?? ''
    if (!senderDev) return null
    const peerDev =
      existing.local_role === 'initiator'
        ? (existing.acceptor_coordination_device_id ?? '').trim()
        : (existing.initiator_coordination_device_id ?? '').trim()
    if (peerDev && senderDev === peerDev) return tok
    return null
  }
  const senderId = input.sender_wrdesk_user_id
  if (existing.local_role === 'initiator' && existing.acceptor && senderId === existing.acceptor.wrdesk_user_id) {
    return tok
  }
  if (existing.local_role === 'acceptor' && senderId === existing.initiator.wrdesk_user_id) {
    return tok
  }
  return null
}

function buildRefreshRecord(
  existing: HandshakeRecord,
  input: VerifiedCapsuleInput,
  _tierDecision: TierDecision,
): HandshakeRecord {
  const cpTok = inboundPeerP2pAuthTokenUpdate(existing, input)
  return {
    ...existing,
    current_tier_signals: input.tierSignals,
    last_seq_received: input.seq,
    last_capsule_hash_received: input.capsule_hash,
    ...(cpTok ? { counterparty_p2p_token: cpTok } : {}),
  }
}

/** context-sync: updates seq/hash; ACCEPTED → ACTIVE when roundtrip completes.
 * Only transition to ACTIVE when BOTH: (1) received other's context_sync (seq>=1),
 * (2) own context_sync is durably enqueued (tryEnqueue → `last_seq_sent` + `last_capsule_hash_sent`).
 * `context_sync_pending` alone is not used for this gate.
 */
function buildContextSyncRecord(
  existing: HandshakeRecord,
  input: VerifiedCapsuleInput,
): HandshakeRecord {
  const nextState = getNextStateAfterInboundContextSync(existing, input.seq)
  if (nextState === HS.ACTIVE) {
    // Hard gate: a handshake never becomes ACTIVE without both peer keys. The throw rolls the
    // transaction back (state stays ACCEPTED) and the caller records a visible step issue.
    const missing = missingPeerKeys(existing)
    if (missing.length > 0) {
      console.error('[HANDSHAKE] ACTIVE refused: peer keys missing', {
        handshakeId: existing.handshake_id,
        localRole: existing.local_role,
        missing,
      })
      throw new Error(`${PEER_KEYS_MISSING}: ${missing.join(', ')}`)
    }
  }
  const cpTok = inboundPeerP2pAuthTokenUpdate(existing, input)
  return {
    ...existing,
    state: nextState,
    last_seq_received: input.seq,
    last_capsule_hash_received: input.capsule_hash,
    ...(nextState === HS.ACTIVE ? { expires_at: null } : {}),
    ...(cpTok ? { counterparty_p2p_token: cpTok } : {}),
  }
}

function buildRevokeRecord(
  existing: HandshakeRecord,
  input: VerifiedCapsuleInput,
): HandshakeRecord {
  const cpTok = inboundPeerP2pAuthTokenUpdate(existing, input)
  return {
    ...existing,
    state: HS.REVOKED,
    revoked_at: new Date().toISOString(),
    revocation_source: 'remote-capsule',
    last_seq_received: input.seq,
    last_capsule_hash_received: input.capsule_hash,
    ...(cpTok ? { counterparty_p2p_token: cpTok } : {}),
  }
}

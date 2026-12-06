/**
 * Handshake IPC handlers for WebSocket RPC and HTTP routes.
 *
 * WebSocket RPC methods: handshake.*
 * HTTP routes: /api/handshake/*
 */

import { toHandshakeView, toHandshakeViews } from './handshakeView'
import type { HandshakeState, SSOSession, HandshakeRecord, BeapKeyAgreementMaterial } from './types'
import { x25519 } from '@noble/curves/ed25519'
import type { ContextBlockProof } from './canonicalRebuild'
import { ReasonCode, HandshakeState as HS, buildDefaultReceiverPolicy } from './types'
// Context resolution imports removed — content enters only via the BEAP-Capsule pipeline
import {
  getHandshakeRecord,
  listHandshakeRecords,
  deleteHandshakeRecord,
  updateHandshakeSigningKeys,
  updateHandshakeRecord,
  updateHandshakeContextSyncPending,
  refreshInternalHandshakePersistenceFlags,
  getPendingP2PBeapMessages,
  markP2PPendingBeapProcessed,
  // getPendingPlainEmails / markPlainEmailProcessed removed — Phase B, PR B-3.1.
  // plain_email_inbox table was dropped in schema v65.
} from './db'
import { sealedQuery, prepareSealedOperationalUpdate } from '../sealed-storage'
import { resealWithAiAnalysis } from '../email/sealedContentUpdate'
import { isInternalCoordinationIdentityComplete } from './internalPersistence'
import { queryContextBlocks, queryContextBlocksWithGovernance } from './contextBlocks'
import { authorizeAction, diagnoseHandshakeInactive, isHandshakeActive, resolveEffectivePolicy } from './enforcement'
import { revokeHandshake, deleteRevokedRelationshipContent } from './revocation'
import {
  buildInitiateCapsule,
  buildInitiateCapsuleWithContent,
  buildAcceptCapsule,
  buildRefreshCapsule,
  buildRevokeCapsule,
} from './capsuleBuilder'
import { submitCapsuleViaRpc, deserializeCapsuleToRawInput } from './capsuleTransport'
import {
  formInitiatorRelationship,
  stageInboundInitiate,
  listConnectOffers,
  declineConnectOffer,
  pendingOfferForHandshake,
  prepareFormationConsent,
  type FormationConsentRef,
} from './formationPipeline'
// The staged-offer table has exactly one owning module (pinned by the Phase-4
// acceptance test: no second module may read or build an alternate listing),
// so the O6 status gate lives there and is imported here.
import { revalidateOfferStatusForConsent, type ConnectOfferPreview } from './connectOfferStaging'
// Seal-key-source policy: which providers a row MAY be verified with, derived
// from the row's content class. The row's own `seal_key_source` tag records
// only how it WAS written, and is stale on legacy rows.
import { verificationKeySourcesForInboxRow } from '../email/inboxRowSealPolicy'

/**
 * Per-row key-source policy for the extension's sealed inbox reads.
 *
 * Before this, these reads routed from `seal_key_source` alone, so a legacy
 * inner-sealed NON-confidential row was filtered whenever the inner vault was
 * locked — invisible in the extension while the Electron inbox showed it, and
 * recorded as a tamper event even though nothing about the row was tampered.
 *
 * The policy is applied per row, not per query: a batch mixes confidential rows
 * (inner only) with non-confidential ones (outer, then inner), and one union
 * list for the whole batch would let a confidential row verify against the
 * outer key.
 */
function inboxRowKeySources(row: { source_type?: unknown; handshake_id?: unknown }) {
  return verificationKeySourcesForInboxRow({
    source_type: typeof row.source_type === 'string' ? row.source_type : null,
    handshake_id: typeof row.handshake_id === 'string' ? row.handshake_id : null,
  })
}
import { handleIngestionRPC } from '../ingestion/ipc'
import { resolveProfile } from '@repo/ingestion-core'
import { attachHandshakeProfilesAndSyncScope } from './handshakeConfidentiality'
import { sendCapsuleViaEmail } from './emailTransport'
import { computeBlockHash, type ContextBlockForCommitment } from './contextCommitment'
import {
  createDefaultGovernance,
  createMessageGovernance,
  baselineFromHandshake,
  baselineFromPolicySelections,
  filterBlocksForLocalAI,
  filterBlocksForCloudAI,
  filterBlocksForExport,
  filterBlocksForSearch,
  filterBlocksForPeerTransmission,
  filterBlocksForAutoReply,
  type ContextItemGovernance,
  type UsagePolicy,
} from './contextGovernance'
import {
  insertContextStoreEntry,
  getContextStoreByHandshake,
  updateContextStoreStatus,
  updateContextStoreStatusBulk,
  updateHandshakePolicySelections,
} from './db'
import { tryEnqueueContextSync, retryDeferredInitialContextSyncForInternalHandshake } from './contextSyncEnqueue'
import { deriveRelationshipId } from './relationshipId'
import { enqueueOutboundCapsule, logProcessOutboundQueueFailure, processOutboundQueue, type ProcessOutboundQueueResult } from './outboundQueue'
import { assertSandboxDataEgressAllowed, isEffectiveSandboxNode } from '../sandbox/sandboxOutboundPolicy'
import { notifyBeapDeliveryAck, waitForBeapDeliveryAck } from '../p2p/beapDeliveryAck'
import { randomBytes, randomUUID } from 'crypto'
import { getP2PConfig, getEffectiveRelayEndpoint } from '../p2p/p2pConfig'
import { normalizeCoordinationUrlForLocalDial } from '../p2p/coordinationUrlLocalDial'
import { registerHandshakeWithRelay } from '../p2p/relaySync'
import { resolvePairingCodeViaCoordination } from './resolvePairingCode'
import { processIncomingInput } from '../ingestion/ingestionPipeline'
import { replayBufferedContextSync } from '../p2p/coordinationWs'
import { canonicalRebuild } from './canonicalRebuild'
import { verifyWireV4, viewFromCoreV4 } from './coreV4'
import { commitSentV4, emitHandshakeV4, HandshakeEmitError, type EmittedV4 } from './outboundV4'
import { getHandshakePins } from './peerKeyPins'
import { semanticSearch } from './embeddings'
import { SEMANTIC_SEARCH_LOG_TAG } from './contextRetrievalTypes'
import { validateReceiverEmail, isSameAccountHandshakeEmails } from '../../../../../packages/shared/src/handshake/receiverEmailValidation'
import {
  validateInternalEndpointFields,
  validateInternalEndpointPairDistinct,
  validateInternalInitiateContract,
  isValidPairingCodeFormat,
  normalizePairingCode,
  formatPairingCodeForDisplay,
  INTERNAL_ENDPOINT_ERROR_CODES as INTERNAL_ERROR_CODES,
} from '../../../../../packages/shared/src/handshake/internalEndpointValidation'
import {
  coordinationDevicePairForInternalRecord,
  internalRelayCapsuleWireOptsFromRecord,
} from './internalCoordinationWire'
import { formatLocalInternalRelayValidationJson } from './internalRelayOutboundGuards'
import { getCanonicalRelayDeviceId } from '../p2p/relayDeviceBinding'
import { coordinationRegistryUserIdsForSession } from '../p2p/relayIdentity'
import {
  getPairingCode as getOrchestratorPairingCode,
} from '../orchestrator/orchestratorModeStore'
import { safeFingerprint } from '../security/cryptoFingerprint'
import {
  filterHandshakeRecordsForCurrentSession,
  handshakeRowVisibilityForSession,
} from './handshakeAccountIsolation'

/** Set `WR_P2P_SEND_KEY_DIAG=1` to log legacy key-substring diagnostics (default: fingerprint-only on errors). */
const P2P_SEND_KEY_DIAG = process.env.WR_P2P_SEND_KEY_DIAG === '1'

/** Coordination registry must use JWT `sub` for both parties when the handshake is same-account, or same-user device routing never engages. */
function coordinationAcceptorUserIdForRegistration(
  session: SSOSession,
  receiverEmail: string,
  receiverUserId: string,
  opts: { explicitInternal?: boolean },
): string {
  if (opts.explicitInternal || isSameAccountHandshakeEmails(session.email, receiverEmail)) {
    return session.sub
  }
  return receiverUserId
}

/**
 * Orchestrator instance id for relay registration — optional; omit when unavailable
 * (cross-party unchanged).
 *
 * Uses a static import (see top of file). The previous dynamic `require()` worked
 * under CommonJS but throws `ReferenceError: require is not defined` once the
 * Electron main bundle is emitted as ESM (vite-plugin-electron + `"type": "module"`).
 * The silently-caught throw was the root cause of `INTERNAL_ENDPOINT_INCOMPLETE`
 * for every internal initiate, even when the renderer had a valid `instanceId`.
 */
/** Same value as coordination WebSocket `device_id` and outbound `sender_device_id` — `getCanonicalRelayDeviceId`. */
function getLocalDeviceIdForRelay(): string | undefined {
  try {
    const id = getCanonicalRelayDeviceId()
    return id ?? undefined
  } catch (err) {
    console.warn('[handshake.ipc] getLocalDeviceIdForRelay: orchestrator store unavailable:', err)
    return undefined
  }
}

/**
 * Local 6-digit pairing code from the orchestrator config. Used for the self-pair
 * check at initiate time and to render the "this device's code" diagnostic in the
 * acceptance mismatch message.
 *
 * Same ESM-safe static import pattern as `getLocalDeviceIdForRelay`.
 */
function getLocalPairingCode(): string | undefined {
  try {
    const code = getOrchestratorPairingCode()
    return typeof code === 'string' && /^\d{6}$/.test(code.trim()) ? code.trim() : undefined
  } catch (err) {
    console.warn('[handshake.ipc] getLocalPairingCode: orchestrator store unavailable:', err)
    return undefined
  }
}

/**
 * Format a `validateInternalEndpointFields` failure into the wire-level error
 * string returned by the IPC ("CODE: message"). For counterparty failures of
 * fields the renderer / resolve step is supposed to populate (`device_role`,
 * `computer_name`), the validator's own message already says "Internal error,
 * please report" — we additionally log at ERROR so the bug is captured even if
 * the user never reports it.
 *
 * For local failures (`device_id` / `device_role` / `computer_name`) we also log
 * at WARN level — these are user-actionable Settings issues, not bugs, but the
 * log helps when triaging "user said it didn't work" tickets.
 */
function formatInternalEndpointValidationFailure(
  v: import('../../../../../packages/shared/src/handshake/internalEndpointValidation').InternalEndpointPairValidationResult,
  context: { call: 'initiate' | 'buildForDownload' | 'accept'; handshake_id?: string },
): string {
  const tag = `[handshake.${context.call}]`
  const ctx = context.handshake_id ? ` handshake_id=${context.handshake_id}` : ''
  if (v.side === 'counterparty' && (v.missing_field === 'device_role' || v.missing_field === 'computer_name')) {
    console.error(
      `${tag} INTERNAL_ENDPOINT_INCOMPLETE programmer-bug: counterparty.${v.missing_field} not populated by renderer/resolve${ctx}`,
    )
  } else if (v.side === 'local' && v.missing_field) {
    console.warn(
      `${tag} INTERNAL_ENDPOINT_INCOMPLETE local Settings gap: ${v.missing_field}${ctx}`,
    )
  }
  return `${v.code}: ${v.message}`
}
import { vaultService } from '../vault/rpc'
import { USER_PACKAGE_BUILDER_SEND_SOURCE } from '../email/mergeExtensionDepackaged'
import {
  getDeviceX25519PublicKey,
  getDeviceX25519KeyPair,
  DeviceKeyNotFoundError,
} from '../device-keys/deviceKeyStore'

// ── Key Agreement: always generate paired keys in main process (qBEAP decrypt requires local secrets) ──

/** Thrown when device-bound key agreement cannot proceed (internal strict path or normal-accept guard). */
class BoundKeyAgreementError extends Error {
  readonly code: 'ERR_HANDSHAKE_BOUND_KEY_MISSING' | 'ERR_HANDSHAKE_ACCEPT_X25519_GUARD'

  constructor(
    message: string,
    code: 'ERR_HANDSHAKE_BOUND_KEY_MISSING' | 'ERR_HANDSHAKE_ACCEPT_X25519_GUARD' = 'ERR_HANDSHAKE_BOUND_KEY_MISSING',
  ) {
    super(message)
    this.name = 'BoundKeyAgreementError'
    this.code = code
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

type EnsureKeyAgreementKeysOptions = {
  /**
   * Internal handshakes: never mint a random X25519 keypair here — use caller-provided pubkey
   * (extension) or the orchestrator `device_keys` row. Otherwise fail fast (capsule vs encrypt drift).
   * Normal `handshake.accept` rejects a missing caller X25519 before this runs (see preflight below).
   * Other call sites (e.g. initiate) may still use ephemeral fallback when the caller omits the key.
   */
  strictDeviceBoundX25519?: boolean
  /**
   * Normal cross-principal `handshake.accept` only (`record.same_principal !== true`).
   * When true, the ephemeral X25519 mint branch is unreachable: missing key throws
   * `ERR_HANDSHAKE_ACCEPT_X25519_GUARD` after a loud log (regression / preflight bypass).
   */
  forbidEphemeralX25519ForNormalAccept?: boolean
  /** Present with `forbidEphemeralX25519ForNormalAccept` so guard failures emit structured `[HANDSHAKE][ACCEPT_X25519]` diagnostics. */
  normalAcceptX25519BindingDiag?: {
    handshake_id: string
    local_role: string | null | undefined
    same_principal: boolean
    rawParams: unknown
    ingress: string
  }
}

/**
 * Single extraction for `handshake.accept` X25519 — preflight and `ensureKeyAgreementKeys` MUST use this
 * so wire shapes cannot pass the guard yet reach ephemeral fallback (e.g. snake_case only).
 *
 * Acceptors pass X25519 via `senderX25519PublicKeyB64`, wire alias `sender_x25519_public_key_b64`, or nested
 * `key_agreement.x25519_public_key_b64`.
 */
function acceptorX25519FromHandshakeAcceptParams(params: unknown): string {
  const p = params as {
    senderX25519PublicKeyB64?: string | null
    sender_x25519_public_key_b64?: string | null
    key_agreement?: { x25519_public_key_b64?: string | null }
  }
  const camel = p?.senderX25519PublicKeyB64?.trim() ?? ''
  if (camel.length > 0) return camel
  const snake = typeof p?.sender_x25519_public_key_b64 === 'string' ? p.sender_x25519_public_key_b64.trim() : ''
  if (snake.length > 0) return snake
  return p?.key_agreement?.x25519_public_key_b64?.trim() ?? ''
}

/** Low-noise structured diagnostic for normal accept X25519 binding failures (no secrets / key material). */
export function logNormalAcceptX25519BindingFailure(diag: {
  handshake_id: string
  local_role?: string | null
  same_principal?: boolean
  params: unknown
  ingress: string
}): void {
  const p = diag.params as {
    senderX25519PublicKeyB64?: string | null
    key_agreement?: { x25519_public_key_b64?: string | null } | null
  } | null
  const has_senderX25519PublicKeyB64 =
    typeof p?.senderX25519PublicKeyB64 === 'string' && p.senderX25519PublicKeyB64.trim().length > 0
  const nested = p?.key_agreement?.x25519_public_key_b64
  const has_nested_key_agreement_x25519 = typeof nested === 'string' && nested.trim().length > 0
  console.warn(
    '[HANDSHAKE][ACCEPT_X25519]',
    JSON.stringify({
      handshake_id: diag.handshake_id,
      local_role: diag.local_role ?? null,
      same_principal: diag.same_principal === true,
      has_senderX25519PublicKeyB64,
      has_nested_key_agreement_x25519,
      ingress: diag.ingress,
    }),
  )
}

function handshakeAcceptMissingX25519Result(handshake_id: string) {
  const msg =
    'ERR_HANDSHAKE_ACCEPT_X25519_REQUIRED: Normal handshake accept requires the acceptor device X25519 public key ' +
    '(`senderX25519PublicKeyB64`, `sender_x25519_public_key_b64`, or `key_agreement.x25519_public_key_b64`). ' +
    'If it is omitted, Electron would generate an ephemeral X25519 key here, which breaks key continuity with the acceptor device and qBEAP decryption.'
  return {
    type: 'handshake-accept-result' as const,
    success: false as const,
    error: msg,
    code: 'ERR_HANDSHAKE_ACCEPT_X25519_REQUIRED' as const,
    handshake_id,
    email_sent: false,
    email_error: undefined,
    local_result: { success: false as const, error: msg },
    context_sync_status: 'skipped' as const,
    electronGeneratedMlkemSecret: null,
    message: undefined,
  }
}

async function ensureKeyAgreementKeys(
  params: {
    sender_x25519_public_key_b64?: string | null
    sender_mlkem768_public_key_b64?: string | null
  },
  options?: EnsureKeyAgreementKeysOptions,
): Promise<BeapKeyAgreementMaterial> {
  const strictDeviceX25519 = options?.strictDeviceBoundX25519 === true
  // X25519: use the key provided by the caller (extension device key) when valid.
  // The extension sends its persistent chrome.storage device key so that the key
  // exchanged in the handshake capsule matches the key used at encrypt time.
  // Generating a fresh random key here (as the old code did) caused a split-brain:
  // the acceptor stored key A, but the sender encrypted with key B → AES-GCM auth failure.
  const providedX25519 = params.sender_x25519_public_key_b64?.trim()
  let x25519Pub: string
  let x25519Priv: string | null

  if (providedX25519 && providedX25519.length > 0) {
    // Caller supplied the extension's device public key. No private key is available here —
    // ECDH at send time is performed by the extension using its own chrome.storage private key.
    x25519Pub = providedX25519
    x25519Priv = null
    console.log('[KEY-AGREEMENT] Using caller-provided X25519 public key (extension device key)')
  } else if (strictDeviceX25519) {
    try {
      const devPub = await getDeviceX25519PublicKey()
      x25519Pub = devPub.trim()
      x25519Priv = null
      console.log('[KEY-AGREEMENT] Using orchestrator device X25519 public key (strict internal continuity)')
    } catch (e) {
      if (e instanceof DeviceKeyNotFoundError) {
        throw new BoundKeyAgreementError(
          'ERR_HANDSHAKE_BOUND_KEY_MISSING: Internal handshake requires a stable X25519 identity. ' +
            'Pass senderX25519PublicKeyB64 (or key_agreement.x25519_public_key_b64), or provision the orchestrator device key.',
        )
      }
      throw e
    }
  } else if (options?.forbidEphemeralX25519ForNormalAccept === true) {
    // Condition: non-internal handshake.accept passed forbidEphemeralX25519ForNormalAccept but landed in
    // the would-be ephemeral branch (no caller X25519 after trim, strictDeviceBoundX25519 false).
    // Preflight in handshake.accept should have returned ERR_HANDSHAKE_ACCEPT_X25519_REQUIRED first.
    const d = options.normalAcceptX25519BindingDiag
    logNormalAcceptX25519BindingFailure({
      handshake_id: d?.handshake_id ?? '(unknown)',
      local_role: d?.local_role,
      same_principal: d?.same_principal,
      params: d?.rawParams ?? {},
      ingress: d?.ingress ?? 'ensureKeyAgreementKeys.forbid_ephemeral_x25519',
    })
    throw new BoundKeyAgreementError(
      'ERR_HANDSHAKE_ACCEPT_X25519_GUARD: Normal cross-principal handshake.accept must not mint an ephemeral X25519 keypair. ' +
        'A device public key is required; this path means a guard was bypassed.',
      'ERR_HANDSHAKE_ACCEPT_X25519_GUARD',
    )
  } else {
    // ERR_HANDSHAKE_BOUND_KEY_MISSING: generating a fresh X25519 keypair in a bound flow means
    // the acceptor will store a key the sender never uses for encryption — AES-GCM auth WILL fail.
    // Callers that genuinely need ephemeral keys (non-bound test flows) must pass the key explicitly.
    const x25519PrivKey = x25519.utils.randomPrivateKey()
    const x25519PubKey = x25519.getPublicKey(x25519PrivKey)
    x25519Pub = Buffer.from(x25519PubKey).toString('base64')
    x25519Priv = Buffer.from(x25519PrivKey).toString('base64')
    console.error(
      '[KEY-AGREEMENT] ERR_HANDSHAKE_BOUND_KEY_MISSING: No X25519 key provided — generating fresh keypair.',
      'This is a fatal drift risk in bound handshake flows.',
      'Ensure the extension sends senderX25519PublicKeyB64 before calling initiate/accept/buildForDownload.',
    )
  }

  // ML-KEM: same logic. Use the caller-provided public key when valid.
  // The ML-KEM secret key is NOT sent over IPC (it stays in chrome.storage on the extension).
  // Electron stores the Electron-generated ML-KEM secret for the initiator's own receive path.
  // When the extension sends its ML-KEM public key, that becomes the key the acceptor uses
  // for encapsulation when sending back — and the extension holds the matching secret.
  const providedMlkem = params.sender_mlkem768_public_key_b64?.trim()
  let mlkemPub: string
  let mlkemSecret: string | null

  if (providedMlkem && providedMlkem.length > 0) {
    mlkemPub = providedMlkem
    mlkemSecret = null
    console.log('[KEY-AGREEMENT] Using caller-provided ML-KEM-768 public key (extension session key)')
  } else {
    const pq = await import('@noble/post-quantum/ml-kem')
    const mlkemKeypair = pq.ml_kem768.keygen()
    mlkemPub = Buffer.from(mlkemKeypair.publicKey).toString('base64')
    mlkemSecret = Buffer.from(mlkemKeypair.secretKey).toString('base64')
    console.error(
      '[KEY-AGREEMENT] ERR_HANDSHAKE_BOUND_KEY_MISSING: No ML-KEM key provided — generating fresh keypair.',
      'Electron-generated secret MUST be returned to the extension via electronGeneratedMlkemSecret.',
      'If caller discards that field, inbound hybrid qBEAP WILL fail AES-GCM decryption.',
    )
  }

  return {
    sender_x25519_public_key_b64: x25519Pub,
    sender_mlkem768_public_key_b64: mlkemPub,
    sender_x25519_private_key_b64: x25519Priv,
    sender_mlkem768_secret_key_b64: mlkemSecret,
  }
}

// ── Context Block Helpers ──

const MAX_MESSAGE_BYTES = 32 * 1024

/** Map structured field path to human-readable label for Search result titles. */
const PATH_TO_LABEL: Record<string, string> = {
  'billing.payment_methods': 'Payment details',
  'tax.vat_number': 'VAT number',
  'tax.registration_number': 'Registration details',
  'company.legal_name': 'Legal company',
  'company.name': 'Company name',
  'company.address': 'Address',
  'company.headquarters': 'Headquarters',
  'company.country': 'Country',
  'company.links': 'Links',
  'contact.general.email': 'Contact email',
  'contact.general.phone': 'Contact phone',
  'contact.support.email': 'Support email',
  'contact.support.phone': 'Support phone',
  'contact.persons': 'Contact details',
  'opening_hours.schedule': 'Opening hours',
}
function pathToHumanLabel(path: string): string {
  return PATH_TO_LABEL[path] ?? (path.split('.').pop() ?? path).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
}

/** Recursively collect string values from JSON for snippet display (avoids raw JSON in UI). */
function collectStringsFromJson(val: unknown): string[] {
  if (val == null) return []
  if (typeof val === 'string') return [val]
  if (typeof val === 'number' || typeof val === 'boolean') return [String(val)]
  if (Array.isArray(val)) return val.flatMap((v) => collectStringsFromJson(v))
  if (typeof val === 'object') return Object.values(val).flatMap((v) => collectStringsFromJson(v))
  return []
}

/** Extract readable snippet from payload (JSON or plain text) for search result display. */
function extractSnippetFromPayload(payload: string, maxLen = 200): string {
  if (!payload || typeof payload !== 'string') return ''
  const trimmed = payload.trim()
  if (!trimmed) return ''
  try {
    const parsed = JSON.parse(trimmed)
    if (typeof parsed === 'string') return trimmed.length > maxLen ? trimmed.slice(0, maxLen) + '…' : trimmed
    if (parsed && typeof parsed === 'object') {
      const parts = collectStringsFromJson(parsed).filter(Boolean)
      const text = parts.join(' ').replace(/\s+/g, ' ').trim()
      return text.length > maxLen ? text.slice(0, maxLen) + '…' : text
    }
  } catch { /* not JSON */ }
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) + '…' : trimmed
}
const MAX_BLOCKS_PER_CAPSULE = 64

/** Raw block from client; may include per-item policy (Phase 2) */
interface RawBlockWithPolicy extends ContextBlockForCommitment {
  policy_mode?: 'inherit' | 'override'
  policy?: { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }
}

/** Result of building blocks with per-item policy map (block_id -> effective policy) */
interface BuildBlocksResult {
  blocks: ContextBlockForCommitment[]
  blockPolicyMap: Map<string, { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }>
}

/**
 * Convert raw RPC params (pre-built context_blocks and/or a plain message string)
 * into a fully formed ContextBlockForCommitment array ready for the capsule builder.
 *
 * block_ids assigned here are provisional — the capsule builder will
 * reassign canonical IDs scoped to the handshake_id.
 *
 * Phase 2: When raw blocks have policy_mode=override and policy, those are collected
 * in blockPolicyMap for per-item governance resolution.
 */
function buildContextBlocksFromParams(
  rawBlocks: RawBlockWithPolicy[] | ContextBlockForCommitment[] | undefined,
  rawMessage: string | undefined,
): ContextBlockForCommitment[] {
  const result = buildContextBlocksFromParamsWithPolicy(rawBlocks, rawMessage)
  return result.blocks
}

function buildContextBlocksFromParamsWithPolicy(
  rawBlocks: RawBlockWithPolicy[] | ContextBlockForCommitment[] | undefined,
  rawMessage: string | undefined,
): BuildBlocksResult {
  const blocks: ContextBlockForCommitment[] = []
  const blockPolicyMap = new Map<string, { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }>()

  if (Array.isArray(rawBlocks)) {
    for (const b of rawBlocks) {
      if (blocks.length >= MAX_BLOCKS_PER_CAPSULE) break
      if (
        typeof b.block_id === 'string' && b.block_id.length > 0 && b.block_id.length <= 256 &&
        typeof b.block_hash === 'string' && /^[a-f0-9]{64}$/.test(b.block_hash) &&
        typeof b.type === 'string' && b.type.length > 0 &&
        b.content !== undefined && b.content !== null
      ) {
        const recomputed = computeBlockHash(b.content)
        if (recomputed !== b.block_hash) continue
        blocks.push(b)
        const withPolicy = b as RawBlockWithPolicy
        if (withPolicy.policy_mode === 'override' && withPolicy.policy) {
          blockPolicyMap.set(b.block_id, withPolicy.policy)
        }
      }
    }
  }

  if (typeof rawMessage === 'string' && rawMessage.trim().length > 0) {
    const content = rawMessage.trim()
    if (Buffer.byteLength(content, 'utf-8') <= MAX_MESSAGE_BYTES && blocks.length < MAX_BLOCKS_PER_CAPSULE) {
      const blockHash = computeBlockHash(content)
      blocks.push({
        block_id: `ctx-msg-pending`,
        block_hash: blockHash,
        type: 'plaintext',
        content,
      })
    }
  }

  return { blocks, blockPolicyMap }
}

/**
 * Resolve HS Context Profile IDs to ContextBlockForCommitment[].
 * Requires vault service and Publisher+ tier. Used when acceptor attaches
 * Vault Profiles during handshake accept.
 *
 * Uses __og_vault_service_ref when available; falls back to vaultService
 * direct import when ref is undefined (avoids ref lifecycle issues).
 */
function resolveProfileIdsToContextBlocks(
  profileIds: string[],
  session: SSOSession,
  handshakeId: string,
  scope: 'acceptor' | 'initiator' = 'acceptor',
): ContextBlockForCommitment[] {
  const ref = (globalThis as any).__og_vault_service_ref as { resolveHsProfilesForHandshake?: (tier: string, ids: string[]) => any[] } | undefined

  // ── Diagnostic logging ──
  console.log('[HS Profile Resolution] resolveProfileIdsToContextBlocks:', {
    profileIds,
    profileCount: profileIds?.length ?? 0,
    refDefined: !!ref,
    resolveFnDefined: !!ref?.resolveHsProfilesForHandshake,
  })
  if (!ref?.resolveHsProfilesForHandshake) {
    console.warn('[HS Profile Resolution] [CRITICAL] resolveHsProfilesForHandshake not available on vault service ref — attempting fallback to vaultService direct')
  }

  if (!profileIds?.length) return []

  let resolveFn = ref?.resolveHsProfilesForHandshake
  if (!resolveFn) {
    try {
      resolveFn = vaultService?.resolveHsProfilesForHandshake?.bind(vaultService)
      if (resolveFn) {
        console.log('[HS Profile Resolution] Using vaultService direct fallback (ref was undefined)')
      }
    } catch (e: any) {
      console.warn('[HS Profile Resolution] Fallback failed:', e?.message ?? e)
    }
  }

  if (!resolveFn) {
    console.warn('[HS Profile Resolution] [CRITICAL] resolveHsProfilesForHandshake not available — profile blocks will be empty')
    return []
  }

  const effectiveTier = session.canonical_tier ?? session.plan
  const tier = (effectiveTier === 'enterprise' || effectiveTier === 'publisher' || effectiveTier === 'publisher_lifetime')
    ? (effectiveTier as 'enterprise' | 'publisher' | 'publisher_lifetime')
    : 'free'
  if (tier === 'free') {
    console.log('[HS Profile Resolution] Tier is free — skipping profile resolution')
    return []
  }

  try {
    const resolved = resolveFn(tier, profileIds)

    // ── Post-resolution diagnostic ──
    console.log('[HS Profile Resolution] Resolved:', {
      profileCount: resolved?.length ?? 0,
      profiles: (resolved ?? []).map((r: any) => ({
        name: r?.profile?.name,
        docCount: r?.documents?.length ?? 0,
        docs: (r?.documents ?? []).map((d: any) => ({
          filename: d?.filename,
          hasExtractedText: !!(d?.extracted_text),
          extractionStatus: d?.extraction_status,
        })),
      })),
    })

    const blocks: ContextBlockForCommitment[] = []
    const shortId = handshakeId.replace(/^hs-/, '').slice(0, 8)
    const scopeLabel = scope === 'acceptor' ? 'acceptor' : 'initiator'
    for (let i = 0; i < resolved.length && blocks.length < MAX_BLOCKS_PER_CAPSULE; i++) {
      const { profile, documents } = resolved[i]
      const profileSensitive = documents.some((d: any) => d.sensitive === true)
      const content = JSON.stringify({
        profile: { id: profile.id, name: profile.name, description: profile.description, fields: profile.fields, custom_fields: profile.custom_fields },
        documents: documents.map((d: any) => ({
          id: d.id,
          filename: d.filename,
          label: d.label ?? null,
          document_type: d.document_type ?? null,
          extracted_text: d.extracted_text,
          sensitive: !!d.sensitive,
        })),
      })
      const blockHash = computeBlockHash(content)
      blocks.push({
        block_id: `ctx-${shortId}-${scopeLabel}-${String(i + 1).padStart(3, '0')}`,
        block_hash: blockHash,
        type: 'vault_profile',
        content,
        scope_id: scope,
        profileSensitive,
      } as any)
    }
    console.log('[HS Profile Resolution] Built', blocks.length, 'blocks')
    return blocks
  } catch (err: any) {
    console.error('[HS Profile Resolution] Resolution threw:', err?.message ?? err)
    return []
  }
}

// ── SSO Session Provider ──

export type SSOSessionProvider = () => SSOSession | undefined
export type OidcTokenProvider = () => Promise<string | null>

let _getSession: SSOSessionProvider = () => undefined
let _getOidcToken: OidcTokenProvider = async () => null

/**
 * Inject the SSO session provider. Called once at app startup.
 * The provider returns the currently authenticated SSOSession,
 * or undefined if no session is active.
 */
export function setSSOSessionProvider(provider: SSOSessionProvider): void {
  _getSession = provider
}

/**
 * Inject the OIDC token provider for coordination service auth.
 */
export function setOidcTokenProvider(provider: OidcTokenProvider): void {
  _getOidcToken = provider
}

/** @internal */
export function _resetSSOSessionProvider(): void {
  _getSession = () => undefined
  _getOidcToken = async () => null
}

/**
 * Return the current SSO session, or undefined if none is active.
 * Exported so main.ts can use it without going through the vault service.
 */
export function getCurrentSession() {
  return _getSession()
}

/** OIDC bearer for coordination `register-handshake` and deferred context_sync drain (mirrors setOidcTokenProvider). */
export function getCoordinationOidcToken(): Promise<string | null> {
  return _getOidcToken()
}

function requireSession(): SSOSession {
  const session = _getSession()
  if (!session) {
    throw new Error('No active SSO session. Authentication required for handshake operations.')
  }
  return session
}

function getCounterpartyEmail(record: HandshakeRecord, session: SSOSession): string {
  if (record.initiator.wrdesk_user_id === session.wrdesk_user_id) {
    return record.acceptor?.email ?? ''
  }
  return record.initiator.email
}

/**
 * Handshake v4: queue a signed capsule for the peer (its P2P endpoint, else the coordination
 * relay), record it as sent, and start a drain. For capsules sent without an email account.
 */
function enqueueV4ToPeer(db: any, record: HandshakeRecord, emitted: EmittedV4): { enqueued: boolean; error?: string } {
  const endpoint = record.p2p_endpoint?.trim() || getEffectiveRelayEndpoint(getP2PConfig(db), null)
  if (!endpoint) return { enqueued: false, error: 'NO_P2P_ENDPOINT' }
  const enq = enqueueOutboundCapsule(db, record.handshake_id, endpoint, emitted.wire)
  if (!enq.enqueued) return { enqueued: false, error: (enq as { invariant?: string }).invariant ?? 'ENQUEUE_FAILED' }
  commitSentV4(db, emitted)
  processOutboundQueue(db, _getOidcToken).catch((e) => logProcessOutboundQueueFailure(`handshake.v4[${record.handshake_id}]`, e))
  return { enqueued: true }
}

/**
 * Design 3.3: local revocation sends a revoke signed by this side's key to the peer (best effort;
 * the local revocation never depends on it). Needs a sent chain on this handshake: an acceptor
 * that never accepted has nothing the peer could verify and sends nothing.
 */
function sendRevokeToPeer(db: any, session: SSOSession, handshakeId: string): { sent: boolean; reason?: string } {
  try {
    const record = getHandshakeRecord(db, handshakeId)
    if (!record || record.state === HS.REVOKED) return { sent: false, reason: 'NO_RECORD' }
    if (!getHandshakePins(db, handshakeId)?.local_sig_kid) return { sent: false, reason: 'NO_V4_KEYS' }
    const localPub = record.local_public_key ?? ''
    const localPriv = record.local_private_key ?? ''
    if (!localPub || !localPriv) return { sent: false, reason: 'NO_LEGACY_KEYS' } // builder still signs legacy until 7e
    const peerIsAcceptor = record.initiator.wrdesk_user_id === session.wrdesk_user_id
    const counterpartyUserId = peerIsAcceptor ? record.acceptor?.wrdesk_user_id ?? '' : record.initiator.wrdesk_user_id
    let localDev: string | undefined
    try { localDev = getLocalDeviceIdForRelay() } catch { localDev = undefined }
    const flat = buildRevokeCapsule(session, {
      handshake_id: handshakeId,
      counterpartyUserId,
      counterpartyEmail: getCounterpartyEmail(record, session),
      last_seq_sent: record.last_seq_sent ?? 0,
      last_seq_received: record.last_seq_received,
      last_capsule_hash_received: record.last_capsule_hash_received,
      local_public_key: localPub,
      local_private_key: localPriv,
      ...(internalRelayCapsuleWireOptsFromRecord(record, localDev) ?? {}),
    })
    const emitted = emitHandshakeV4(db, flat)
    const r = enqueueV4ToPeer(db, record, emitted)
    return r.enqueued ? { sent: true } : { sent: false, reason: r.error }
  } catch (err) {
    const reason = err instanceof HandshakeEmitError ? err.code : 'BUILD_FAILED'
    console.warn('[HANDSHAKE] revoke not sent to peer:', { handshake_id: handshakeId, reason })
    return { sent: false, reason }
  }
}

/**
 * Display-only projection of a staged Connect offer for the pending list.
 * NOT a relationship row — nothing is persisted; `connect_offer_id` marks it
 * so accept/decline route through the consent gate. `connect_offer_preview`
 * is what the accept dialog renders; its hash is returned with the accept and
 * pinned at consent (HC5).
 */
function connectOfferToDisplayRecord(offer: {
  offer_id: string
  handshake_id: string
  capsule_json: string
  sender_email: string | null
  sender_iss: string | null
  sender_sub: string | null
  sender_wrdesk_user_id: string | null
  receiver_email: string | null
  profile_id: string
  staged_at: string
  expires_at: string
  preview?: ConnectOfferPreview
}): HandshakeRecord {
  let capsule: Record<string, any> = {}
  try { capsule = JSON.parse(offer.capsule_json) } catch { /* display only */ }
  const receiverPolicy = buildDefaultReceiverPolicy()
  const effectivePolicyResult = resolveEffectivePolicy(null, receiverPolicy)
  return {
    handshake_id: offer.handshake_id,
    relationship_id: (capsule.relationship_id as string) ?? '',
    state: HS.PENDING_REVIEW,
    initiator: {
      email: offer.sender_email ?? '',
      wrdesk_user_id: offer.sender_wrdesk_user_id ?? '',
      iss: offer.sender_iss ?? '',
      sub: offer.sender_sub ?? '',
    },
    acceptor: null,
    local_role: 'acceptor',
    sharing_mode: null,
    reciprocal_allowed: capsule.reciprocal_allowed === true,
    tier_snapshot: null as any,
    current_tier_signals: (capsule.tierSignals as any) ?? { plan: 'free', hardwareAttestation: null, dnsVerification: null, wrStampStatus: null },
    last_seq_sent: 0,
    last_seq_received: 0,
    last_capsule_hash_sent: '',
    last_capsule_hash_received: (capsule.capsule_hash as string) ?? '',
    effective_policy: 'unsatisfiable' in effectivePolicyResult ? (null as any) : effectivePolicyResult,
    external_processing: (capsule.external_processing as any) ?? 'none',
    created_at: offer.staged_at,
    activated_at: null,
    expires_at: offer.expires_at,
    revoked_at: null,
    revocation_source: null,
    initiator_wrdesk_policy_hash: (capsule.wrdesk_policy_hash as string) ?? '',
    initiator_wrdesk_policy_version: (capsule.wrdesk_policy_version as string) ?? '',
    acceptor_wrdesk_policy_hash: null,
    acceptor_wrdesk_policy_version: null,
    initiator_context_commitment: (capsule.context_commitment as string) ?? null,
    acceptor_context_commitment: null,
    p2p_endpoint: null,
    local_p2p_auth_token: '',
    counterparty_p2p_token: null,
    receiver_email: offer.receiver_email ?? null,
    ...(offer.profile_id === 'internal_device'
      ? {
          same_principal: true,
          initiator_device_name: (capsule.sender_computer_name as string) ?? null,
          initiator_device_role: (capsule.sender_device_role as any) ?? null,
          internal_peer_pairing_code:
            typeof capsule.receiver_pairing_code === 'string' && /^\d{6}$/.test(capsule.receiver_pairing_code.trim())
              ? capsule.receiver_pairing_code.trim()
              : null,
        }
      : {}),
    ...({
      connect_offer_id: offer.offer_id,
      ...(offer.preview
        ? { connect_offer_preview: { preview: offer.preview.preview, preview_hash: offer.preview.preview_hash } }
        : {}),
    } as unknown as Partial<HandshakeRecord>),
  } as HandshakeRecord
}

/**
 * Phase 4 (Q1) [IX.3.1 rules 3–4]: consent to a staged Connect offer. Writes
 * the Hash-Pinned consent record, then re-runs the staged capsule through the
 * ONE pipeline behind the consent gate — the only way a relationship row is
 * created from an inbound invitation.
 */
async function consentToStagedOffer(
  db: any,
  offer: { offer_id: string; handshake_id: string; capsule_json: string },
  session: SSOSession,
  expectedPreviewHash?: string,
): Promise<{ ok: true; record: HandshakeRecord } | { ok: false; reason: string; error?: string }> {
  // O6 — consent-time re-validation (Phase 4 / 4B). The offer's status was
  // checked when it was staged, but consent happens later and a publisher can
  // withdraw, be revoked, or be suspended inside that window. Re-check the
  // three A6 layers against what is on the row NOW; a mid-window transition
  // fails consent rather than binding the operator to a promise that has since
  // been retracted. The 7-day offer timeout is UI staleness only and is not
  // this gate.
  const statusGate = revalidateOfferStatusForConsent(db, offer.offer_id)
  if (!statusGate.ok) {
    console.warn('[CONNECT_OFFER] consent refused by status re-validation:', {
      offer_id: offer.offer_id,
      reason: statusGate.reason,
    })
    return { ok: false, reason: statusGate.reason, error: statusGate.error }
  }

  const prep = prepareFormationConsent({
    offerId: offer.offer_id,
    actorWrdeskUserId: session.wrdesk_user_id,
    expectedPreviewHash,
  })
  if (!prep.ok) return { ok: false, reason: prep.reason }

  // v4 offers are staged as the rebuilt view plus the original signed wire; consent re-ingests the
  // wire itself so the full verification runs again over exactly what the sender signed.
  let consentBody = offer.capsule_json
  try {
    const staged = JSON.parse(offer.capsule_json) as Record<string, unknown>
    if (staged && typeof staged === 'object' && staged.wire_v4 && typeof staged.wire_v4 === 'object') {
      consentBody = JSON.stringify(staged.wire_v4)
    }
  } catch { /* malformed rows fail in ingest below */ }
  const result = await handleIngestionRPC(
    'ingestion.ingest',
    {
      rawInput: deserializeCapsuleToRawInput(consentBody),
      sourceType: 'internal',
      transportMeta: { channel_id: 'connect-offer-consent', mime_type: 'application/vnd.beap+json' },
      formationConsent: prep.consentRef satisfies FormationConsentRef,
    },
    db,
    session,
  )
  if (!result?.success) {
    return {
      ok: false,
      reason: result?.handshake_result?.reason ?? result?.reason ?? 'INGEST_FAILED',
      error: result?.error,
    }
  }
  const record = getHandshakeRecord(db, offer.handshake_id)
  if (!record) return { ok: false, reason: 'RECORD_NOT_CREATED' }
  return { ok: true, record }
}

/**
 * Row-level session authorization for single-handshake IPC reads/deletes.
 * Fail closed (treat as not found) when there is no SSO session or the session
 * is not a visible party on the row — same rules as handshake.list filtering.
 */
function assertRecordVisibleToCurrentSession(
  record: HandshakeRecord | null | undefined,
): { ok: true; record: HandshakeRecord } | { ok: false } {
  if (!record) return { ok: false }
  const session = getCurrentSession()
  if (!session) return { ok: false }
  if (!handshakeRowVisibilityForSession(record, session).ok) return { ok: false }
  return { ok: true, record }
}

export async function handleHandshakeRPC(
  method: string,
  params: any,
  db: any,
): Promise<any> {
  switch (method) {
    case 'handshake.queryStatus': {
      const raw = getHandshakeRecord(db, params.handshakeId)
      const gated = assertRecordVisibleToCurrentSession(raw)
      return {
        type: 'handshake-status',
        record: gated.ok ? toHandshakeView(gated.record) : null,
        reason: gated.ok ? ReasonCode.OK : ReasonCode.HANDSHAKE_NOT_FOUND,
      }
    }

    case 'handshake.get': {
      const { handshake_id } = params as { handshake_id: string }
      if (!handshake_id) return { error: 'handshake_id is required' }
      const raw = getHandshakeRecord(db, handshake_id)
      const gated = assertRecordVisibleToCurrentSession(raw)
      if (!gated.ok) return { error: 'Handshake not found', reason: ReasonCode.HANDSHAKE_NOT_FOUND }
      return { record: toHandshakeView(gated.record) }
    }

    case 'handshake.getPendingP2PBeapMessages': {
      const items = getPendingP2PBeapMessages(db)
      return { type: 'p2p-pending-beap-list', items }
    }

    case 'handshake.ackPendingP2PBeap': {
      const { id } = params as { id: number }
      if (typeof id !== 'number') return { success: false, error: 'id is required' }
      if (!db) return { success: false, error: 'Database unavailable' }
      markP2PPendingBeapProcessed(db, id)
      return { success: true }
    }

    case 'handshake.getPendingPlainEmails': {
      // Phase B, PR B-3.1 (Gap 2): plain_email_inbox was dropped in schema v65.
      // Return empty list to avoid breaking callers that poll this endpoint.
      return { type: 'plain-email-list', items: [] }
    }

    case 'handshake.ackPendingPlainEmail': {
      // Phase B, PR B-3.1 (Gap 2): plain_email_inbox was dropped; no-op.
      return { success: true }
    }

    case 'handshake.requestContextBlocks': {
      const { handshakeId, scopes, purpose } = params
      const auth = authorizeAction(db, handshakeId, 'read-context', scopes ?? [], new Date())
      if (!auth.allowed) {
        return { type: 'context-blocks', blocks: [], reason: auth.reason }
      }
      let blocks = queryContextBlocksWithGovernance(db, handshakeId)
      const record = getHandshakeRecord(db, handshakeId)
      const baseline = record ? baselineFromHandshake(record) : null
      if (purpose === 'local_ai') {
        blocks = filterBlocksForLocalAI(blocks, baseline)
      } else if (purpose === 'cloud_ai') {
        blocks = filterBlocksForCloudAI(blocks, baseline)
      } else if (purpose === 'export') {
        blocks = filterBlocksForExport(blocks, baseline)
      } else if (purpose === 'search') {
        blocks = filterBlocksForSearch(blocks, baseline)
      } else if (purpose === 'peer_transmission') {
        blocks = filterBlocksForPeerTransmission(blocks, baseline)
      } else if (purpose === 'auto_reply') {
        blocks = filterBlocksForAutoReply(blocks, baseline)
      }
      return { type: 'context-blocks', blocks, reason: ReasonCode.OK }
    }

    case 'handshake.authorizeAction': {
      const { handshakeId, action, scopes } = params
      const result = authorizeAction(db, handshakeId, action, scopes ?? [], new Date())
      return { type: 'authorization-result', allowed: result.allowed, reason: result.reason }
    }

    case 'handshake.initiateRevocation': {
      const { handshakeId } = params
      try {
        let session: SSOSession
        try { session = requireSession() } catch (err: any) {
          return { type: 'revocation-result', success: false, reason: ReasonCode.UNAUTHENTICATED }
        }
        // Phase 4 (Q1): declining a staged Connect offer (no record yet)
        // consumes the offer — nothing to revoke, nothing was formed.
        if (!getHandshakeRecord(db, handshakeId)) {
          const offer = pendingOfferForHandshake(handshakeId)
          if (offer) {
            declineConnectOffer(offer.offer_id)
            return { type: 'revocation-result', success: true, reason: ReasonCode.OK }
          }
        }
        // Handshake v4 (design 3.3): the peer receives a signed revoke (best effort, queued
        // before the local state changes); the receiver-side ingress filter stays in force.
        const peer = sendRevokeToPeer(db, session, handshakeId)
        await revokeHandshake(db, handshakeId, 'local-user', session.wrdesk_user_id)
        return { type: 'revocation-result', success: true, reason: ReasonCode.OK, peer_notified: peer.sent, ...(peer.reason ? { peer_notify_reason: peer.reason } : {}) }
      } catch {
        return { type: 'revocation-result', success: false, reason: ReasonCode.INTERNAL_ERROR }
      }
    }

    case 'handshake.deleteRevokedContent': {
      // Phase 4 (Q8): content deletion is a SEPARATE explicit operator action —
      // never part of revocation itself. Only valid on an already-REVOKED
      // relationship; audit rows are never deleted (evidence persists).
      const { handshakeId } = params
      let session: SSOSession
      try { session = requireSession() } catch {
        return { type: 'revoked-content-delete-result', success: false, reason: 'UNAUTHENTICATED' }
      }
      try {
        const r = deleteRevokedRelationshipContent(db, handshakeId, session.wrdesk_user_id)
        if (!r.ok) {
          return { type: 'revoked-content-delete-result', success: false, reason: r.reason }
        }
        return {
          type: 'revoked-content-delete-result',
          success: true,
          reason: ReasonCode.OK,
          blocks_deleted: r.blocks_deleted,
          embeddings_deleted: r.embeddings_deleted,
        }
      } catch {
        return { type: 'revoked-content-delete-result', success: false, reason: ReasonCode.INTERNAL_ERROR }
      }
    }

    case 'handshake.importCapsule': {
      const { capsuleJson } = params as { capsuleJson: string }
      if (!capsuleJson || typeof capsuleJson !== 'string') {
        return { success: false, error: 'capsuleJson is required', reason: 'INVALID_INPUT' }
      }
      let session: SSOSession
      try { session = requireSession() } catch (err: any) {
        return { success: false, error: err.message, reason: 'NO_SESSION' }
      }
      if (!db) {
        return { success: false, error: 'Database unavailable. Please unlock vault or ensure you are logged in.', reason: 'DB_UNAVAILABLE' }
      }
      const rawInput = {
        body: capsuleJson,
        mime_type: 'application/vnd.beap+json' as const,
        headers: { 'content-type': 'application/vnd.beap+json' },
      }
      const result = await processIncomingInput(rawInput, 'file_upload', { mime_type: 'application/vnd.beap+json' })
      if (!result.success) {
        return { success: false, error: result.reason ?? 'Capsule validation failed', reason: result.validation_reason_code ?? 'VALIDATION_FAILED' }
      }
      const { distribution } = result
      if (distribution.target !== 'handshake_pipeline') {
        return { success: false, error: 'Capsule is not a handshake capsule', reason: 'NOT_HANDSHAKE_PIPELINE' }
      }
      const cap = distribution.validated_capsule?.capsule as Record<string, unknown> | undefined
      const capsuleType = (cap?.capsule_type as string) ?? ''
      const handshakeId = (cap?.handshake_id as string) ?? ''
      console.log('[IMPORT] Parsed OK, type:', capsuleType, 'id:', handshakeId)
      if (capsuleType !== 'initiate') {
        return { success: false, error: `Only initiate capsules can be imported. Got: ${capsuleType}`, reason: 'NOT_INITIATE_CAPSULE' }
      }

      // LAYER 3 — Import validation: reject if receiver_email does not match current user
      const capsuleReceiverEmail = cap?.receiver_email as string | undefined
      const importCheck = validateReceiverEmail(capsuleReceiverEmail, session.email)
      if (!importCheck.valid) {
        const receiverDisplay = (capsuleReceiverEmail && String(capsuleReceiverEmail).trim()) || '(unknown)'
        return {
          success: false,
          error: `Cannot import: This handshake is addressed to ${receiverDisplay}. Your account (${session.email}) is not the intended recipient. Ask the sender to create a new handshake for your email address.`,
          reason: 'RECEIVER_EMAIL_MISMATCH',
        }
      }

      const existing = getHandshakeRecord(db, handshakeId)
      if (existing) {
        return { success: false, error: 'Handshake already exists', reason: 'HANDSHAKE_ALREADY_EXISTS' }
      }
      // Handshake v4: the invitation is staged only after its signature verifies (self-signed
      // initiate, kid bound to the published key set). Older formats are refused here.
      const validatedCapsule = distribution.validated_capsule.capsule as unknown as Record<string, unknown>
      if (!validatedCapsule || !('wire_v4' in validatedCapsule)) {
        return {
          success: false,
          error: 'This invitation was created by an older WR Desk version. Ask the sender to update and send a new one.',
          reason: 'UNSUPPORTED_CAPSULE_VERSION',
        }
      }
      const rebuildResult = canonicalRebuild(validatedCapsule)
      if (!rebuildResult.ok) {
        return { success: false, error: rebuildResult.reason ?? 'Canonical rebuild failed', reason: 'CANONICAL_REBUILD_FAILED' }
      }

      // Phase 4 (Q1) [IX.3.1]: a .beap import is an inbound INVITATION. It
      // lands in the Connect-offer staging store — never the relationship
      // store. The record is created only when the user consents (accept).
      const rebuilt = rebuildResult.capsule as Record<string, any>
      const v4 = verifyWireV4(rebuilt.wire_v4, null)
      if (!v4.ok || v4.coreHash !== rebuilt.capsule_hash) {
        return { success: false, error: 'The invitation signature does not verify.', reason: 'SIGNATURE_INVALID' }
      }
      const senderIdentity = (rebuilt?.senderIdentity ?? cap?.senderIdentity) as
        | { email?: string; iss?: string; sub?: string; wrdesk_user_id?: string }
        | undefined
      const capsuleSenderEmail = (senderIdentity?.email ?? rebuilt?.sender_email ?? cap?.sender_email) as string | undefined
      const sameAccount =
        !!capsuleSenderEmail && isSameAccountHandshakeEmails(capsuleSenderEmail, capsuleReceiverEmail)
      const staging = stageInboundInitiate({
        handshake_id: handshakeId,
        capsule: rebuilt,
        capsule_hash: (rebuilt?.capsule_hash as string) ?? '',
        sender_email: capsuleSenderEmail ?? null,
        sender_iss: senderIdentity?.iss ?? null,
        sender_sub: senderIdentity?.sub ?? null,
        sender_wrdesk_user_id: (senderIdentity?.wrdesk_user_id ?? rebuilt?.sender_wrdesk_user_id ?? null) as string | null,
        receiver_email: capsuleReceiverEmail ?? null,
        source_type: 'file_upload',
        ...(sameAccount ? { profile_id_override: 'internal_device' } : {}),
      })
      if (!staging.staged && staging.reason !== 'duplicate') {
        return { success: false, error: `Connect offer staging failed: ${staging.reason}`, reason: 'STAGING_FAILED' }
      }

      return {
        success: true,
        staged: true,
        offer_id: staging.offerId,
        handshake_id: handshakeId,
        // Display-compat: staged offers surface in the pending list; consent
        // (accept) creates the actual record.
        state: HS.PENDING_REVIEW,
        sender: (senderIdentity ?? capsuleSenderEmail) as { email?: string } | string,
      }
    }

    case 'handshake.listConnectOffers': {
      // Suppressed offers are structurally unreachable from this surface
      // [IX.3.1 rule 2] — listConnectOffers only reads unsuppressed verified rows.
      try {
        return { type: 'connect-offer-list', offers: listConnectOffers() }
      } catch (e: any) {
        return { type: 'connect-offer-list', offers: [], error: e?.message }
      }
    }

    case 'handshake.consentToOffer': {
      const { offer_id, expected_preview_hash } = params as { offer_id: string; expected_preview_hash?: string }
      if (!offer_id) return { success: false, error: 'offer_id is required' }
      let session: SSOSession
      try { session = requireSession() } catch (err: any) {
        return { success: false, error: err.message, reason: 'NO_SESSION' }
      }
      if (!db) return { success: false, error: 'Database unavailable', reason: 'DB_UNAVAILABLE' }
      const offers = listConnectOffers()
      const offer = offers.find((o) => o.offer_id === offer_id)
      if (!offer) return { success: false, error: 'Offer not consentable', reason: 'OFFER_NOT_CONSENTABLE' }
      const consent = await consentToStagedOffer(db, offer, session, expected_preview_hash)
      if (!consent.ok) {
        return { success: false, error: consent.error ?? consent.reason, reason: consent.reason }
      }
      return { success: true, handshake_id: consent.record.handshake_id, state: consent.record.state }
    }

    case 'handshake.declineOffer': {
      const { offer_id } = params as { offer_id: string }
      if (!offer_id) return { success: false, error: 'offer_id is required' }
      const declined = declineConnectOffer(offer_id)
      return { success: declined.ok }
    }

    case 'handshake.list': {
      const filter = params?.filter as { state?: HandshakeState; relationship_id?: string; same_principal?: boolean } | undefined
      let records = listHandshakeRecords(db, filter)

      // LAYER 2 — Pending acceptor: receiver must match current email (in addition to account isolation)
      const session: SSOSession | undefined = getCurrentSession()
      if (session?.email) {
        const userEmails = session.email
        records = records.filter((r) => {
          if (r.local_role === 'initiator') return true
          if (r.state === HS.ACCEPTED || r.state === HS.ACTIVE || r.state === HS.EXPIRED || r.state === HS.REVOKED) {
            return true
          }
          if (r.local_role === 'acceptor' && (r.state === HS.PENDING_ACCEPT || r.state === HS.PENDING_REVIEW)) {
            const check = validateReceiverEmail(r.receiver_email, userEmails)
            return check.valid
          }
          return true
        })
      }

      // LAYER 3 — Account isolation: only initiator/acceptor for this SSO session; internal same-principal
      records = filterHandshakeRecordsForCurrentSession(records, session)

      // Phase 4 (Q1): staged Connect offers surface in the pending list as
      // display-only entries (state PENDING_REVIEW, marked connect_offer_id).
      // Consent (accept) creates the actual record; suppressed offers are
      // structurally absent from listConnectOffers.
      let offerRecords: HandshakeRecord[] = []
      if (!params?.filter?.state || params.filter.state === HS.PENDING_REVIEW) {
        try {
          const knownIds = new Set(records.map((r) => r.handshake_id))
          offerRecords = listConnectOffers()
            .filter((o) => !knownIds.has(o.handshake_id))
            .filter((o) => {
              if (!session?.email) return true
              const check = validateReceiverEmail(o.receiver_email, session.email)
              return check.valid
            })
            .map((o) => connectOfferToDisplayRecord(o))
        } catch (e: any) {
          console.warn('[HANDSHAKE] Connect offer list merge failed:', e?.message)
        }
      }

      return { type: 'handshake-list', records: toHandshakeViews([...records, ...offerRecords]) }
    }

    case 'handshake.delete': {
      const { handshakeId } = params as { handshakeId: string }
      if (!handshakeId) return { success: false, error: 'handshakeId is required' }
      const raw = getHandshakeRecord(db, handshakeId)
      const gated = assertRecordVisibleToCurrentSession(raw)
      if (!gated.ok) {
        return { success: false, error: 'Handshake not found', reason: ReasonCode.HANDSHAKE_NOT_FOUND }
      }
      const result = deleteHandshakeRecord(db, handshakeId)
      return result.success ? { success: true } : { success: false, error: result.error }
    }

    case 'handshake.sendBeapViaP2P': {
      const { handshakeId, packageJson, sendSource, _beapMsgId } = params as {
        handshakeId: string
        packageJson: string
        sendSource?: string
        _beapMsgId?: string
      }
      const _msgId = _beapMsgId ?? `main-${Date.now().toString(36)}`
      console.log(
        `[BEAP_MSG_MAIN] received channel=handshake:sendBeapViaP2P messageId=${_msgId} handshake=${handshakeId ?? 'none'} payloadBytes=${typeof packageJson === 'string' ? packageJson.length : 0}`,
      )
      if (!handshakeId || !packageJson) {
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=missing_required_params`)
        return { success: false, error: 'handshakeId and packageJson are required' }
      }
      if (sendSource !== USER_PACKAGE_BUILDER_SEND_SOURCE) {
        console.warn('[P2P-SEND] Blocked — sendSource must be user_package_builder, got:', sendSource)
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=invalid_send_source`)
        return {
          success: false,
          error:
            'BEAP P2P send requires explicit user action (Send). Automatic or background sends are disabled.',
        }
      }
      if (!db) {
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=db_unavailable`)
        return { success: false, error: 'Database unavailable' }
      }
      // Sandbox outbound lockdown (defense-in-depth, independent of the queue choke
      // point): a sandbox-role node never sends a human-composed BEAP message_package.
      if (isEffectiveSandboxNode(db)) {
        const egress = assertSandboxDataEgressAllowed({ operation: 'beap_send' })
        if (!egress.ok) {
          console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=${egress.code}`)
          return { success: false, queued: false, error: egress.message, code: egress.code }
        }
      }
      const activeCheck = diagnoseHandshakeInactive(db, handshakeId, new Date())
      if (!activeCheck.active) {
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=handshake_inactive`)
        return { success: false, error: activeCheck.reason }
      }
      const { canPerform } = await import('../vault/capabilityBroker')
      const sendCap = canPerform('beap_send', { handshakeId })
      if (!sendCap.allowed) {
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=${sendCap.reasonCode}`)
        return {
          success: false,
          queued: false,
          error: sendCap.userMessage,
          code: sendCap.reasonCode,
        }
      }
      const record = getHandshakeRecord(db, handshakeId)
      if (!record) {
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=handshake_not_found`)
        return { success: false, error: 'Handshake not found' }
      }
      const targetEndpoint = record.p2p_endpoint?.trim()
      if (!targetEndpoint) {
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=no_p2p_endpoint`)
        return { success: false, error: 'Recipient has no P2P endpoint' }
      }

      // ── Hard guard: handshake MUST have a bound local X25519 key for P2P send ──
      // Handshakes created before schema v50 have NULL local_x25519_public_key_b64.
      // Without this key we cannot validate the three-way invariant and the package
      // will be built with an unverified device key that the receiver cannot trust.
      // This is ERR_HANDSHAKE_LOCAL_KEY_MISSING — distinct from MISMATCH (key present
      // but differs). Re-establishment is the only safe path.
      if (!record.local_x25519_public_key_b64?.trim()) {
        console.error(
          '[P2P-SEND] ERR_HANDSHAKE_LOCAL_KEY_MISSING: handshake has no bound local X25519 key stored.',
          'Handshake was created before schema v50 (key-binding persistence).',
          'Delete and re-establish the handshake.',
          { handshakeId, state: record.state },
        )
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=ERR_HANDSHAKE_LOCAL_KEY_MISSING`)
        return {
          success: false,
          queued: false,
          error: [
            'ERR_HANDSHAKE_LOCAL_KEY_MISSING: This handshake has no bound local X25519 public key stored.',
            'It was created before key-binding persistence was added.',
            'Delete and re-establish the handshake — the receiver cannot validate sender identity without it.',
          ].join(' '),
          code: 'ERR_HANDSHAKE_LOCAL_KEY_MISSING',
        }
      }
      let pkg: object
      try {
        pkg = JSON.parse(packageJson) as object
      } catch (err: any) {
        console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=invalid_package_json`)
        return { success: false, error: `Invalid package: ${err?.message ?? 'decode failed'}` }
      }
      // Main-process diagnostic: compare DB peer_* / local_* to wire header (sender keys in package).
      try {
        const pkgAny = pkg as Record<string, unknown>
        const header = pkgAny?.header as Record<string, unknown> | undefined
        const hdr =
          header?.crypto && typeof header.crypto === 'object' && header.crypto !== null
            ? (header.crypto as Record<string, unknown>)
            : pkgAny?.crypto && typeof pkgAny.crypto === 'object' && pkgAny.crypto !== null
              ? (pkgAny.crypto as Record<string, unknown>)
              : {}
        const senderX25519B64 =
          typeof hdr.senderX25519PublicKeyB64 === 'string' ? hdr.senderX25519PublicKeyB64 : ''
        if (P2P_SEND_KEY_DIAG) {
          console.log(
            '[P2P-SEND] SENDER KEY CHECK:',
            JSON.stringify({
              ourPeerX25519ForRecipientFp: record.peer_x25519_public_key_b64 ? safeFingerprint(record.peer_x25519_public_key_b64) : 'NULL',
              ourPeerMlkemForRecipientFp: record.peer_mlkem768_public_key_b64 ? safeFingerprint(record.peer_mlkem768_public_key_b64) : 'NULL',
              ourLocalX25519Fp: record.local_x25519_public_key_b64 ? safeFingerprint(record.local_x25519_public_key_b64) : 'NULL',
              ourLocalMlkemFp: record.local_mlkem768_public_key_b64 ? safeFingerprint(record.local_mlkem768_public_key_b64) : 'NULL',
              headerSenderX25519Fp: senderX25519B64 ? safeFingerprint(senderX25519B64) : 'N/A',
              handshakeId,
              ourRole: record.local_role || 'unknown',
            }),
          )
        } else {
          console.log(
            '[P2P-SEND] SENDER KEY fingerprint check',
            JSON.stringify({
              handshakeId,
              headerSenderFp: senderX25519B64 ? safeFingerprint(senderX25519B64) : null,
              handshakeLocalPubFp: record.local_x25519_public_key_b64
                ? safeFingerprint(record.local_x25519_public_key_b64.trim())
                : null,
            }),
          )
        }
      } catch (e) {
        console.log('[P2P-SEND] Key check parse error:', e)
      }

      // ── Sender-side bound key check ──────────────────────────────────────────
      // The key placed in the header by BeapPackageBuilder (senderX25519PublicKeyB64)
      // MUST match the key stored for this handshake in our local DB
      // (local_x25519_public_key_b64). If they differ the receiver's ECDH will
      // produce a different shared secret and AES-GCM auth will fail on every message.
      try {
        const pkgAny2 = pkg as Record<string, unknown>
        const hdr2 =
          ((pkgAny2?.header as Record<string, unknown> | undefined)?.crypto ??
            pkgAny2?.crypto) as Record<string, unknown> | undefined
        const headerSenderKey =
          typeof hdr2?.senderX25519PublicKeyB64 === 'string'
            ? hdr2.senderX25519PublicKeyB64.trim()
            : ''
        const handshakeLocalKey = record.local_x25519_public_key_b64?.trim() ?? ''
        const keyMatch = headerSenderKey && handshakeLocalKey && headerSenderKey === handshakeLocalKey
        if (P2P_SEND_KEY_DIAG) {
          console.log(
            '[P2P-SEND] BOUND KEY CHECK:',
            JSON.stringify({
              handshakeId,
              localX25519Fp: handshakeLocalKey ? safeFingerprint(handshakeLocalKey) : 'NULL',
              handshakeLocalX25519Fp: handshakeLocalKey ? safeFingerprint(handshakeLocalKey) : 'NULL',
              headerSenderX25519Fp: headerSenderKey ? safeFingerprint(headerSenderKey) : 'NULL',
              match: keyMatch,
            }),
          )
        } else if (handshakeLocalKey && headerSenderKey) {
          console.log(
            '[P2P-SEND] BOUND KEY fingerprints',
            JSON.stringify({
              handshakeId,
              match: keyMatch,
              handshakeLocalFp: safeFingerprint(handshakeLocalKey),
              headerSenderFp: safeFingerprint(headerSenderKey),
            }),
          )
        }
        if (headerSenderKey && handshakeLocalKey && !keyMatch) {
          console.error('[P2P-SEND] ERR_HANDSHAKE_LOCAL_KEY_MISMATCH', handshakeId, {
            handshakeLocalFp: safeFingerprint(handshakeLocalKey),
            headerSenderFp: safeFingerprint(headerSenderKey),
          })
          console.log(`[BEAP_MSG_SEND] failed messageId=${_msgId} reason=ERR_HANDSHAKE_LOCAL_KEY_MISMATCH`)
          return {
            success: false,
            // queued: false is required so callers do not append "— queued for retry".
            // This is a deterministic protocol mismatch that cannot self-heal — the
            // handshake must be re-established with matching keys.
            queued: false,
            error: 'ERR_HANDSHAKE_LOCAL_KEY_MISMATCH: The key in the package header does not match this handshake\'s bound local key. This indicates the sender built the package with a stale or incorrect device key. Delete and re-establish the handshake, or ensure the extension device key has not been regenerated since the handshake was created.',
            code: 'ERR_HANDSHAKE_LOCAL_KEY_MISMATCH',
          }
        }
      } catch (e) {
        console.warn('[P2P-SEND] Bound key check error (non-fatal):', e)
      }

      // `pkg` is parsed JSON: BEAP message package (header/metadata/envelope|payload) from the extension,
      // or a capsule envelope — coordination `/beap/capsule` accepts both (see coordination-service).
      const pkgHeader = (pkg as Record<string, unknown>).header
      const pkgEncoding = pkgHeader && typeof pkgHeader === 'object'
        ? (pkgHeader as Record<string, unknown>).encoding as string | undefined
        : undefined
      console.log(`[BEAP_MSG_SEND] package_created messageId=${_msgId} encoding=${pkgEncoding ?? 'unknown'} handshake=${handshakeId}`)
      console.log(`[BEAP_MSG_SEND] target_selected messageId=${_msgId} handshake=${handshakeId} peer=${record.counterparty_email ?? 'unknown'} endpoint=${targetEndpoint} transport=relay_queue`)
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
      const deliveryResult = await processOutboundQueue(db, _getOidcToken)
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

    case 'handshake.checkSendReady': {
      const { handshakeId } = params as { handshakeId: string }
      if (!handshakeId) return { ready: false, error: 'handshakeId is required' }
      if (!db) return { ready: false, error: 'Database unavailable' }
      const record = getHandshakeRecord(db, handshakeId)
      if (!record) return { ready: false, error: 'Handshake not found' }
      const activeCheck = diagnoseHandshakeInactive(db, handshakeId, new Date())
      if (!activeCheck.active) return { ready: false, error: activeCheck.reason }
      if (!record.p2p_endpoint?.trim()) return { ready: false, error: 'Recipient has no P2P endpoint' }

      // Auto-repair: if the handshake's bound local X25519 public key doesn't match the current
      // device key BUT the private key is NOT stored in the handshake record (it lives in the
      // orchestrator device_keys table), the bound public key can safely be updated.
      //
      // Why: local_x25519_private_key_b64 = NULL means deriveSharedSecretX25519() always uses
      // the current orchestrator device private key regardless of what local_x25519_public_key_b64
      // says. The mismatch only occurred because the device key migration ran after accept and
      // generated a new key. Since the private key is canonical in the orchestrator DB, updating
      // the public key in the handshake record makes them consistent again.
      //
      // IMPORTANT: Do NOT auto-repair when local_x25519_private_key_b64 is non-null.
      // Old handshakes store an ephemeral private key that was used at accept time. That key is
      // still needed by decryptQBeapPackage.ts to decrypt any messages received BEFORE the
      // migration. Nulling it out or overwriting local_x25519_public_key_b64 would permanently
      // destroy the ability to decrypt those old messages. The send path (deriveSharedSecretX25519)
      // now routes through the orchestrator DB regardless — so old handshakes work fine for send.
      let localX25519PublicKey = record.local_x25519_public_key_b64 ?? undefined
      if (record.local_x25519_public_key_b64 && !record.local_x25519_private_key_b64) {
        try {
          const { getDeviceX25519PublicKey: getDevPub } = await import('../device-keys/deviceKeyStore')
          const currentDeviceKey = await getDevPub()
          if (currentDeviceKey && currentDeviceKey.trim() !== record.local_x25519_public_key_b64.trim()) {
            const oldPub = record.local_x25519_public_key_b64
            console.log(
              '[HANDSHAKE] checkSendReady: auto-repairing local_x25519_public_key_b64 — device key changed since accept.',
              P2P_SEND_KEY_DIAG
                ? { handshakeId, oldFp: safeFingerprint(oldPub), newFp: safeFingerprint(currentDeviceKey) }
                : {
                    handshakeId,
                    oldFp: safeFingerprint(oldPub.trim()),
                    newFp: safeFingerprint(currentDeviceKey.trim()),
                  },
            )
            updateHandshakeRecord(db, { ...record, local_x25519_public_key_b64: currentDeviceKey })
            localX25519PublicKey = currentDeviceKey
          }
        } catch (e) {
          // Non-fatal — if device key read fails, return the stored value and let the builder handle it.
          console.warn('[HANDSHAKE] checkSendReady: device key read failed during auto-repair check:', e)
        }
      }

      // Return the live local_x25519_public_key_b64 so the builder can use the DB value
      // instead of the potentially stale value from the extension's cached handshake list.
      // Also return hasStoredPrivateKey so BeapPackageBuilder knows whether to enforce the
      // three-way invariant check (only required for new-flow handshakes where ECDH uses the
      // device key; old-flow handshakes use the stored ephemeral private key so a mismatch
      // against the current device key is expected and safe).
      return {
        ready: true,
        localX25519PublicKey,
        hasStoredPrivateKey: !!record.local_x25519_private_key_b64,
      }
    }

    case 'handshake.isActive': {
      const active = isHandshakeActive(db, params.handshakeId, new Date())
      return { type: 'handshake-status', active, reason: ReasonCode.OK }
    }

    // ── New methods: initiate / accept / refresh ──

    case 'handshake.initiate': {
      const {
        receiverUserId,
        receiverEmail,
        fromAccountId,
        skipVaultContext,
        context_blocks: rawBlocks,
        message: rawMessage,
        profile_ids: initProfileIds,
        profile_items: initProfileItems,
        p2p_endpoint: p2pEndpointParam,
        policy_selections: initPolicySelections,
        profile_id: initProfileIdParam,
        device_name: initDeviceName,
        device_role: initDeviceRole,
        counterparty_device_id: initCounterpartyDeviceIdRaw,
        counterparty_device_role: initCounterpartyDeviceRole,
        counterparty_computer_name: initCounterpartyComputerNameRaw,
        counterparty_pairing_code: initCounterpartyPairingCode,
      } = params as {
        receiverUserId: string
        receiverEmail: string
        fromAccountId: string
        skipVaultContext?: boolean
        context_blocks?: RawBlockWithPolicy[]
        message?: string
        profile_ids?: string[]
        profile_items?: Array<{ profile_id: string; policy_mode?: 'inherit' | 'override'; policy?: { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean } }>
        p2p_endpoint?: string | null
        policy_selections?: { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }
        /**
         * Phase 4 (Q9): formation profile — 'internal_device' for same-principal
         * Cross-Device pairing, omitted/'private_personal' otherwise. Replaces the
         * eliminated `handshake_type` request discriminator.
         */
        profile_id?: string
        device_name?: string
        device_role?: 'host' | 'sandbox'
        counterparty_device_id?: string
        counterparty_device_role?: 'host' | 'sandbox'
        counterparty_computer_name?: string
        /**
         * 6-digit internal pairing code for the target device. When provided (and
         * the profile is same-principal), the IPC handler resolves it to
         * `counterparty_device_id` + `counterparty_computer_name` via the coordination
         * service so the renderer never needs to know the peer's full instance_id.
         * Ignored when `counterparty_device_id` is already provided (legacy callers).
         */
        counterparty_pairing_code?: string
      }

      // Q9: the admission situation is a profile-registry parameter.
      const initProfileRes = resolveProfile(initProfileIdParam ?? 'private_personal', 1)
      if (!initProfileRes.ok) {
        return { success: false, error: `Unknown formation profile: ${initProfileIdParam}` }
      }
      const initSamePrincipal = initProfileRes.record.same_principal

      // Pairing-code routing: receiver_pairing_code is the sole peer identifier for new
      // internal initiate capsules. counterparty_device_id / counterparty_computer_name are
      // accepted for backwards compatibility but no longer required and not used to route
      // — they survive only as descriptive metadata if a caller still passes them.
      const initCounterpartyDeviceId = initCounterpartyDeviceIdRaw
      const initCounterpartyComputerName = initCounterpartyComputerNameRaw
      const initReceiverPairingCode = normalizePairingCode(initCounterpartyPairingCode ?? null)

      if (!receiverUserId || !receiverEmail) {
        return { success: false, error: 'receiverUserId and receiverEmail are required' }
      }

      if (initSamePrincipal) {
        const localRelayId = getLocalDeviceIdForRelay()
        const localPairingCode = getLocalPairingCode()
        const vContract = validateInternalInitiateContract({
          sender_device_id: localRelayId,
          sender_device_role: initDeviceRole,
          sender_computer_name: initDeviceName,
          receiver_pairing_code: initReceiverPairingCode,
          local_pairing_code: localPairingCode,
        })
        if (!vContract.ok) {
          return { success: false, error: formatInternalEndpointValidationFailure(vContract, { call: 'initiate' }) }
        }
      }

      let session: SSOSession
      try { session = requireSession() } catch (err: any) {
        return { success: false, error: err.message }
      }

      const handshakeId = `hs-${randomUUID()}`
      const strictInternalX25519 = initSamePrincipal
      const { blocks: contextBlocks, blockPolicyMap: initBlockPolicyMap } = buildContextBlocksFromParamsWithPolicy(rawBlocks, rawMessage)
      const profileIds = initProfileIds ?? (initProfileItems?.map((i) => i.profile_id) ?? [])
      const profileBlocks = profileIds.length > 0
        ? resolveProfileIdsToContextBlocks(profileIds, session, handshakeId, 'initiator')
        : []
      const allBlocks = [...contextBlocks, ...profileBlocks]
      for (let i = 0; i < profileBlocks.length; i++) {
        const profileId = profileIds[i]
        const item = initProfileItems?.find((it) => it.profile_id === profileId)
        if (item?.policy_mode === 'override' && item?.policy) {
          initBlockPolicyMap.set(profileBlocks[i].block_id, item.policy)
        }
      }
      const p2pConfig = getP2PConfig(db)
      const localEndpoint = p2pConfig.local_p2p_endpoint ?? (typeof process !== 'undefined' ? (process as any).env?.BEAP_P2P_ENDPOINT : null) ?? null
      const p2pEndpoint = p2pEndpointParam ?? getEffectiveRelayEndpoint(p2pConfig, localEndpoint) ?? (typeof process !== 'undefined' ? (process as any).env?.BEAP_P2P_ENDPOINT : null) ?? null
      const p2pAuthToken = p2pEndpoint ? randomUUID() : null

      // Pairing-code → relay device-id resolution. Internal initiates that traverse
      // the coordination relay must carry receiver_device_id on the wire and register
      // acceptor_device_id, or the relay's same-principal initiate guard rejects with
      // initiate_missing_routing_fields / no_route_for_internal_initiate. The renderer
      // only knows the peer by its 6-digit code, so resolve it to the peer instance id
      // here. Legacy callers that still pass counterparty_device_id keep that value.
      // Fail-open: null → out-of-band (email/file) delivery exactly as before.
      let resolvedReceiverDeviceId: string | undefined
      if (initSamePrincipal && initReceiverPairingCode && p2pConfig.use_coordination) {
        if (initCounterpartyDeviceId?.trim()) {
          resolvedReceiverDeviceId = initCounterpartyDeviceId.trim()
        } else {
          const resolvedPeer = await resolvePairingCodeViaCoordination(db, initReceiverPairingCode, _getOidcToken)
          if (resolvedPeer?.instance_id) resolvedReceiverDeviceId = resolvedPeer.instance_id
        }
      }

      let keyAgreementRaw: BeapKeyAgreementMaterial
      try {
        keyAgreementRaw = await ensureKeyAgreementKeys(
          {
            sender_x25519_public_key_b64: (params as any).senderX25519PublicKeyB64 ?? (params as any).key_agreement?.x25519_public_key_b64,
            sender_mlkem768_public_key_b64: (params as any).senderMlkem768PublicKeyB64 ?? (params as any).key_agreement?.mlkem768_public_key_b64,
          },
          { strictDeviceBoundX25519: strictInternalX25519 },
        )
      } catch (e) {
        if (e instanceof BoundKeyAgreementError) {
          return {
            type: 'handshake-initiate-result',
            success: false,
            error: e.message,
            code: e.code,
            handshake_id: handshakeId,
            email_sent: false,
            local_result: { success: false, error: e.message },
            electronGeneratedMlkemSecret: null,
          }
        }
        throw e
      }
      // If the extension provided the ML-KEM secret, store it in the DB record.
      // ensureKeyAgreementKeys sets sender_mlkem768_secret_key_b64=null when a caller-provided public key
      // is used (it assumes the extension holds the secret). We override that here so the Electron-side
      // native decryption path (decryptQBeapPackage) can read the secret from the DB.
      const callerMlkemSecret = (params as any).senderMlkem768SecretKeyB64?.trim() || null
      const keyAgreement = callerMlkemSecret
        ? { ...keyAgreementRaw, sender_mlkem768_secret_key_b64: callerMlkemSecret }
        : keyAgreementRaw

      const { capsule, localBlocks, keypair } = buildInitiateCapsuleWithContent(session, {
        receiverUserId,
        receiverEmail,
        handshake_id: handshakeId,
        ...(allBlocks.length > 0 ? { context_blocks: allBlocks } : {}),
        ...(p2pEndpoint ? { p2p_endpoint: p2pEndpoint } : {}),
        ...(p2pAuthToken ? { p2p_auth_token: p2pAuthToken } : {}),
        sender_x25519_public_key_b64: keyAgreement.sender_x25519_public_key_b64,
        sender_mlkem768_public_key_b64: keyAgreement.sender_mlkem768_public_key_b64,
        ...(initSamePrincipal &&
        initDeviceRole &&
        initDeviceName?.trim() &&
        initReceiverPairingCode
          ? {
              initiatorDeviceRole: initDeviceRole,
              initiatorComputerName: initDeviceName.trim(),
              internalReceiverPairingCode: initReceiverPairingCode,
              ...(resolvedReceiverDeviceId ? { internalReceiverDeviceId: resolvedReceiverDeviceId } : {}),
            }
          : {}),
      })

      // Handshake v4: sign the core now. Only the signed wire leaves this device; the local
      // record is formed from the signed view (capsule_hash = core hash).
      if (!db) {
        return {
          type: 'handshake-initiate-result',
          success: false,
          error: 'Database unavailable. Please unlock vault or ensure you are logged in.',
          code: 'DB_UNAVAILABLE',
          handshake_id: handshakeId,
          email_sent: false,
          local_result: { success: false, error: 'DB_UNAVAILABLE' },
          electronGeneratedMlkemSecret: null,
        }
      }
      const v4Initiate = emitHandshakeV4(db, capsule)
      const initiateForRecord = { ...capsule, ...viewFromCoreV4(v4Initiate.wire.core, v4Initiate.coreHash) } as typeof capsule

      const canonicalBlockPolicyMap = new Map<string, { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }>()
      for (let i = 0; i < allBlocks.length && i < localBlocks.length; i++) {
        const policy = initBlockPolicyMap.get(allBlocks[i].block_id)
        if (policy) canonicalBlockPolicyMap.set(localBlocks[i].block_id, policy)
      }

      const effectiveAccountId = fromAccountId || session.email || ''

      let emailResult: any = null
      if (effectiveAccountId) {
        // Internal handshakes use the same Delivery Method as external (Email via API
        // or Email as attachment). The receiver_pairing_code embedded in the capsule
        // identifies the intended device at acceptance time; the relay email path does
        // not need to know about it. Internal special-casing is intentionally absent.
        emailResult = await sendCapsuleViaEmail(effectiveAccountId, receiverEmail, v4Initiate.wire)
      }

      let localResult: any = { success: true }
      // Phase 3: for internal handshakes with coordination configured, we push the initiate
      // capsule through the relay instead of requiring a file transfer. The download path
      // remains available as a fallback via `handshake.buildForDownload`.
      let relayDelivery:
        | 'pushed_live'
        | 'queued_recipient_offline'
        | 'coordination_unavailable'
        | 'skipped'
        | null = null
      let relayError: string | null = null
      if (db) {
        // Phase 4 (V1): initiator-side formation through the ONE pipeline.
        // The explicit creation act is the consent event; the record carries
        // FormationMeta (profile / ingress_path / capture provenance).
        localResult = formInitiatorRelationship(
          db,
          initiateForRecord,
          session,
          localBlocks,
          keypair,
          initSamePrincipal
            ? { capture_method: 'manual_entry', ingress_path: 'optirando_code_entry', source_reference: 'pairing_code' }
            : { capture_method: 'assisted_email', ingress_path: 'beap_invitation', source_reference: receiverEmail ?? null },
          initPolicySelections,
          canonicalBlockPolicyMap,
          keyAgreement,
        )
        if (localResult.success) commitSentV4(db, v4Initiate)
        if (localResult.success && profileIds.length > 0) {
          try {
            attachHandshakeProfilesAndSyncScope(db, handshakeId, profileIds)
          } catch (e) {
            console.warn('[HANDSHAKE] Could not mirror handshake confidentiality scope on initiate:', e)
          }
        }
        if (localResult.success && (p2pAuthToken || getP2PConfig(db).use_coordination) && receiverEmail) {
          // Registration is blocking: if the relay doesn't know this handshake exists, the
          // accept capsule will 403. Use session.sub (JWT sub claim) — NOT wrdesk_user_id —
          // because the relay extracts sub from the Bearer token for authorization checks.
          const p2pConfig = getP2PConfig(db)
          const localRelayDeviceId = getLocalDeviceIdForRelay()
          const regResult = p2pConfig.use_coordination
            ? await registerHandshakeWithRelay(db, capsule.handshake_id, p2pAuthToken ?? '', receiverEmail, _getOidcToken, {
                initiator_user_id: session.sub,
                acceptor_user_id: coordinationAcceptorUserIdForRegistration(session, receiverEmail, receiverUserId, {
                  explicitInternal: initSamePrincipal,
                }),
                initiator_email: session.email,
                acceptor_email: receiverEmail,
                same_principal: initSamePrincipal,
                ...(localRelayDeviceId ? { initiator_device_id: localRelayDeviceId } : {}),
                ...(initSamePrincipal && resolvedReceiverDeviceId
                  ? { acceptor_device_id: resolvedReceiverDeviceId }
                  : {}),
              })
            : await registerHandshakeWithRelay(db, capsule.handshake_id, p2pAuthToken ?? '', receiverEmail)
          if (!regResult.success) {
            console.error('[HANDSHAKE] Relay registration failed on initiate:', regResult.error, '— handshake_id:', capsule.handshake_id)
          } else {
            console.log('[HANDSHAKE] Relay registration succeeded on initiate:', capsule.handshake_id)
            /* Trigger: relay registration HTTP 200 — internal same-principal row may now route; retry deferred initial context_sync for this id only. */
            retryDeferredInitialContextSyncForInternalHandshake(db, capsule.handshake_id, session, _getOidcToken)
          }

          // Internal initiates traverse the coordination relay with same-principal
          // routing; external initiates are delivered out-of-band via email/file/USB
          // and never reach this branch (`initSamePrincipal` gate
          // below). The relay's per-capsule_type whitelist
          // (packages/coordination-service/src/server.ts:RELAY_ALLOWED_TYPES) includes
          // `'initiate'` and an initiate-specific guard immediately after enforces
          // (a) `handshake_type === 'internal'` on the wire — cross-user initiates
          // are rejected with 400 `initiate_external_not_allowed`,
          // (b) `sender_device_id` and `receiver_device_id` non-empty and distinct —
          // missing fields produce 400 `initiate_missing_routing_fields`,
          // (c) the (sender_device_id, receiver_device_id) pair resolves to a
          // registered same-principal route — no route produces 404
          // `no_route_for_internal_initiate`. The acceptor's WS handler then routes
          // the initiate through the handshake pipeline exactly as a .beap file
          // import would. Both routing fields are populated upstream by
          // `resolvePairingCodeViaCoordination` so the server guards never fire on
          // a healthy client.
          const shouldRelayInitiate =
            initSamePrincipal &&
            p2pConfig.use_coordination === true &&
            !!p2pConfig.coordination_url?.trim() &&
            regResult.success
          if (shouldRelayInitiate) {
            const coordTarget =
              normalizeCoordinationUrlForLocalDial(p2pConfig.coordination_url!.trim()).replace(/\/$/, '') +
              '/beap/capsule'
            const enq = enqueueOutboundCapsule(db, capsule.handshake_id, coordTarget, v4Initiate.wire)
            if (!enq.enqueued) {
              console.warn(
                '[HANDSHAKE] Internal initiate enqueue blocked by relay guard:',
                enq.message,
                '— handshake_id:',
                capsule.handshake_id,
              )
              relayDelivery = 'coordination_unavailable'
              relayError = enq.message
            } else {
              try {
                const drain: ProcessOutboundQueueResult = await processOutboundQueue(db, _getOidcToken)
                if (drain.relayTransportAccepted) {
                  relayDelivery = drain.coordinationRelayDelivery ?? 'pushed_live'
                } else {
                  relayDelivery = 'coordination_unavailable'
                  relayError = drain.error ?? drain.last_queue_error ?? 'Coordination delivery did not complete'
                  console.warn(
                    '[HANDSHAKE] Internal initiate relay push failed:',
                    relayError,
                    '— handshake_id:',
                    capsule.handshake_id,
                  )
                }
              } catch (err: any) {
                relayDelivery = 'coordination_unavailable'
                relayError = err?.message ?? String(err)
                console.warn('[HANDSHAKE] Internal initiate relay push threw:', relayError)
              }
            }
          } else if (initSamePrincipal) {
            // Internal handshake but coordination isn't configured — skip relay push silently.
            relayDelivery = 'skipped'
          }
        }
      } else if (!skipVaultContext) {
        return { success: false, error: 'Vault must be unlocked for contextual handshakes' }
      }

      return {
        type: 'handshake-initiate-result',
        success: localResult.success,
        handshake_id: capsule.handshake_id,
        email_sent: emailResult?.success ?? false,
        email_error: emailResult?.error,
        local_result: localResult,
        // Phase 3: relay_delivery tells the renderer whether the internal initiate capsule
        // was pushed live, queued for the offline peer, or whether coordination was unavailable
        // and the user should fall back to the .beap download path. Null / 'skipped' for
        // external handshakes and for internal handshakes when coordination is not configured.
        relay_delivery: relayDelivery,
        ...(relayError ? { relay_error: relayError } : {}),
        // Non-null when Electron generated the ML-KEM keypair (PQ unavailable in extension at initiate time).
        electronGeneratedMlkemSecret: keyAgreement.sender_mlkem768_secret_key_b64 ?? null,
      }
    }

    case 'handshake.buildForDownload': {
      const {
        receiverUserId: dlReceiverUserId,
        receiverEmail: dlReceiverEmail,
        context_blocks: dlRawBlocks,
        message: dlRawMessage,
        profile_ids: dlProfileIds,
        profile_items: dlProfileItems,
        p2p_endpoint: dlP2PEndpointParam,
        policy_selections: dlPolicySelections,
        profile_id: dlProfileIdParam,
        device_name: dlDeviceName,
        device_role: dlDeviceRole,
        counterparty_device_id: dlCounterpartyDeviceIdRaw,
        counterparty_device_role: dlCounterpartyDeviceRole,
        counterparty_computer_name: dlCounterpartyComputerNameRaw,
        counterparty_pairing_code: dlCounterpartyPairingCode,
      } = params as {
        receiverUserId: string
        receiverEmail: string
        skipVaultContext?: boolean
        context_blocks?: RawBlockWithPolicy[]
        message?: string
        profile_ids?: string[]
        profile_items?: Array<{ profile_id: string; policy_mode?: 'inherit' | 'override'; policy?: { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean } }>
        policy_selections?: { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }
        p2p_endpoint?: string | null
        /** Phase 4 (Q9): formation profile — see `handshake.initiate`. */
        profile_id?: string
        device_name?: string
        device_role?: 'host' | 'sandbox'
        counterparty_device_id?: string
        counterparty_device_role?: 'host' | 'sandbox'
        counterparty_computer_name?: string
        /** See `handshake.initiate` — pairing-code shorthand for internal handshakes. */
        counterparty_pairing_code?: string
      }

      const dlProfileRes = resolveProfile(dlProfileIdParam ?? 'private_personal', 1)
      if (!dlProfileRes.ok) {
        return { success: false, error: `Unknown formation profile: ${dlProfileIdParam}` }
      }
      const dlSamePrincipal = dlProfileRes.record.same_principal

      const dlCounterpartyDeviceId = dlCounterpartyDeviceIdRaw
      const dlCounterpartyComputerName = dlCounterpartyComputerNameRaw
      const dlReceiverPairingCode = normalizePairingCode(dlCounterpartyPairingCode ?? null)

      if (!dlReceiverUserId || !dlReceiverEmail) {
        return { success: false, error: 'receiverUserId and receiverEmail are required' }
      }

      if (dlSamePrincipal) {
        const localRelayIdDl = getLocalDeviceIdForRelay()
        const localPairingCodeDl = getLocalPairingCode()
        const vContractDl = validateInternalInitiateContract({
          sender_device_id: localRelayIdDl,
          sender_device_role: dlDeviceRole,
          sender_computer_name: dlDeviceName,
          receiver_pairing_code: dlReceiverPairingCode,
          local_pairing_code: localPairingCodeDl,
        })
        if (!vContractDl.ok) {
          return { success: false, error: formatInternalEndpointValidationFailure(vContractDl, { call: 'buildForDownload' }) }
        }
      }

      let session: SSOSession
      try { session = requireSession() } catch (err: any) {
        return { success: false, error: err.message }
      }

      const dlHandshakeId = `hs-${randomUUID()}`
      const dlStrictInternalX25519 = dlSamePrincipal
      const { blocks: dlContextBlocks, blockPolicyMap: dlBlockPolicyMap } = buildContextBlocksFromParamsWithPolicy(dlRawBlocks, dlRawMessage)
      const dlProfileIdsList = dlProfileIds ?? (dlProfileItems?.map((i) => i.profile_id) ?? [])
      const dlProfileBlocks = dlProfileIdsList.length > 0
        ? resolveProfileIdsToContextBlocks(dlProfileIdsList, session, dlHandshakeId, 'initiator')
        : []
      const dlAllBlocks = [...dlContextBlocks, ...dlProfileBlocks]
      for (let i = 0; i < dlProfileBlocks.length; i++) {
        const profileId = dlProfileIdsList[i]
        const item = dlProfileItems?.find((it) => it.profile_id === profileId)
        if (item?.policy_mode === 'override' && item?.policy) {
          dlBlockPolicyMap.set(dlProfileBlocks[i].block_id, item.policy)
        }
      }
      const dlP2PConfig = getP2PConfig(db)
      const dlLocalEndpoint = dlP2PConfig.local_p2p_endpoint ?? (typeof process !== 'undefined' ? (process as any).env?.BEAP_P2P_ENDPOINT : null) ?? null
      const dlP2PEndpoint = dlP2PEndpointParam ?? getEffectiveRelayEndpoint(dlP2PConfig, dlLocalEndpoint) ?? (typeof process !== 'undefined' ? (process as any).env?.BEAP_P2P_ENDPOINT : null) ?? null
      const dlP2PAuthToken = dlP2PEndpoint ? randomUUID() : null

      let dlKeyAgreementRaw: BeapKeyAgreementMaterial
      try {
        dlKeyAgreementRaw = await ensureKeyAgreementKeys(
          {
            sender_x25519_public_key_b64: (params as any).senderX25519PublicKeyB64 ?? (params as any).key_agreement?.x25519_public_key_b64,
            sender_mlkem768_public_key_b64: (params as any).senderMlkem768PublicKeyB64 ?? (params as any).key_agreement?.mlkem768_public_key_b64,
          },
          { strictDeviceBoundX25519: dlStrictInternalX25519 },
        )
      } catch (e) {
        if (e instanceof BoundKeyAgreementError) {
          return {
            type: 'handshake-build-result',
            success: false,
            error: e.message,
            code: e.code,
            handshake_id: dlHandshakeId,
            capsule_json: null,
            suggested_filename: null,
            electronGeneratedMlkemSecret: null,
          }
        }
        throw e
      }
      // Override ML-KEM secret with caller-provided value so it gets persisted in the DB record.
      const dlCallerMlkemSecret = (params as any).senderMlkem768SecretKeyB64?.trim() || null
      const dlKeyAgreement = dlCallerMlkemSecret
        ? { ...dlKeyAgreementRaw, sender_mlkem768_secret_key_b64: dlCallerMlkemSecret }
        : dlKeyAgreementRaw

      const { capsule, localBlocks, keypair } = buildInitiateCapsuleWithContent(session, {
        receiverUserId: dlReceiverUserId,
        receiverEmail: dlReceiverEmail,
        handshake_id: dlHandshakeId,
        ...(dlAllBlocks.length > 0 ? { context_blocks: dlAllBlocks } : {}),
        ...(dlP2PEndpoint ? { p2p_endpoint: dlP2PEndpoint } : {}),
        ...(dlP2PAuthToken ? { p2p_auth_token: dlP2PAuthToken } : {}),
        sender_x25519_public_key_b64: dlKeyAgreement.sender_x25519_public_key_b64,
        sender_mlkem768_public_key_b64: dlKeyAgreement.sender_mlkem768_public_key_b64,
        ...(dlSamePrincipal &&
        dlDeviceRole &&
        dlDeviceName?.trim() &&
        dlReceiverPairingCode
          ? {
              initiatorDeviceRole: dlDeviceRole,
              initiatorComputerName: dlDeviceName.trim(),
              internalReceiverPairingCode: dlReceiverPairingCode,
            }
          : {}),
      })

      const dlCanonicalBlockPolicyMap = new Map<string, { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }>()
      for (let i = 0; i < dlAllBlocks.length && i < localBlocks.length; i++) {
        const policy = dlBlockPolicyMap.get(dlAllBlocks[i].block_id)
        if (policy) dlCanonicalBlockPolicyMap.set(localBlocks[i].block_id, policy)
      }

      const localpart = dlReceiverEmail.split('@')[0]?.toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'unknown'

      // Persist the initiator capsule locally so the handshakes row exists.
      // Direct insert — NOT the receive pipeline (ownership would reject).
      // If db is null the session/ledger isn't open — fail immediately so the caller
      // knows the capsule should NOT be exported (it would be undeliverable).
      if (!db) {
        return {
          type: 'handshake-build-result',
          success: false,
          error: 'No active session database — please ensure you are logged in before exporting a handshake capsule.',
          handshake_id: capsule.handshake_id,
          capsule_json: null,
          suggested_filename: null,
        }
      }

      const v4Download = emitHandshakeV4(db, capsule)
      const downloadForRecord = { ...capsule, ...viewFromCoreV4(v4Download.wire.core, v4Download.coreHash) } as typeof capsule
      const shortHash = v4Download.coreHash.slice(0, 8)

      const buildLocalResult = formInitiatorRelationship(
        db,
        downloadForRecord,
        session,
        localBlocks,
        keypair,
        dlSamePrincipal
          ? { capture_method: 'manual_entry', ingress_path: 'optirando_code_entry', source_reference: 'pairing_code' }
          : { capture_method: 'manual_entry', ingress_path: 'optirando.ingress.file_import', source_reference: 'beap_download' },
        dlPolicySelections,
        dlCanonicalBlockPolicyMap,
        dlKeyAgreement,
      )
      if (!buildLocalResult.success) {
        return {
          type: 'handshake-build-result',
          success: false,
          error: buildLocalResult.error,
          handshake_id: capsule.handshake_id,
          capsule_json: null,
          suggested_filename: null,
        }
      }
      commitSentV4(db, v4Download)

      // Register with relay BEFORE returning the capsule so that when the acceptor
      // imports and submits the accept capsule, the relay already knows the routing.
      // We still do this async (non-blocking) because relay registration failure is
      // not fatal for the export — the relay will reject the accept capsule, but the
      // user can retry via email or direct delivery.
      if (dlP2PAuthToken || getP2PConfig(db).use_coordination) {
        const p2pConfig = getP2PConfig(db)
        const localRelayDeviceId = getLocalDeviceIdForRelay()
        // Use session.sub (JWT sub) — relay always authorizes by sub, not wrdesk_user_id.
        const registerPromise = p2pConfig.use_coordination
          ? registerHandshakeWithRelay(db, capsule.handshake_id, dlP2PAuthToken ?? '', dlReceiverEmail, _getOidcToken, {
              initiator_user_id: session.sub,
              acceptor_user_id: coordinationAcceptorUserIdForRegistration(session, dlReceiverEmail, dlReceiverUserId, {
                explicitInternal: dlSamePrincipal,
              }),
              initiator_email: session.email,
              acceptor_email: dlReceiverEmail,
              same_principal: dlSamePrincipal,
              ...(localRelayDeviceId ? { initiator_device_id: localRelayDeviceId } : {}),
              ...(dlSamePrincipal && dlCounterpartyDeviceId?.trim()
                ? { acceptor_device_id: dlCounterpartyDeviceId.trim() }
                : {}),
            })
          : registerHandshakeWithRelay(db, capsule.handshake_id, dlP2PAuthToken ?? '', dlReceiverEmail)

        await registerPromise.then((result) => {
          if (!result.success) {
            console.error('[HANDSHAKE] Relay registration failed on buildForDownload:', result.error, '— handshake_id:', capsule.handshake_id)
          } else {
            console.log('[HANDSHAKE] Relay registration succeeded on buildForDownload:', capsule.handshake_id)
            /* Same trigger as initiate relay reg — single-handshake retry for deferred context_sync. */
            retryDeferredInitialContextSyncForInternalHandshake(db, capsule.handshake_id, session, _getOidcToken)
          }
          // Initiate capsule is NOT sent via relay — only file/email/USB. Relay used after accept.
        }).catch((err: any) => {
          console.error('[HANDSHAKE] Relay registration threw on buildForDownload:', err?.message)
        })
      }

      return {
        type: 'handshake-build-result',
        success: true,
        handshake_id: capsule.handshake_id,
        capsule_json: JSON.stringify(v4Download.wire),
        suggested_filename: `handshake_${localpart}_${shortHash}.beap`,
        // Non-null when Electron generated the ML-KEM keypair (PQ unavailable in extension at buildForDownload time).
        // Extension MUST call storeLocalMlkemSecret(handshake_id, electronGeneratedMlkemSecret) on receipt.
        electronGeneratedMlkemSecret: dlKeyAgreement.sender_mlkem768_secret_key_b64 ?? null,
      }
    }

    case 'handshake.accept': {
      const { handshake_id, sharing_mode: requested_sharing_mode, fromAccountId, context_blocks: receiverRawBlocks, profile_ids: receiverProfileIds, profile_items: receiverProfileItems, p2p_endpoint: p2pEndpointParam, policy_selections: acceptPolicySelections, device_name: acceptDeviceName, device_role: acceptDeviceRole, local_pairing_code_typed: acceptTypedPairingCode, expected_preview_hash: acceptExpectedPreviewHash } = params as {
        handshake_id: string
        sharing_mode: 'receive-only' | 'reciprocal'
        fromAccountId: string
        /** Required for normal (non-internal) accepts — extension device X25519 from chrome.storage. */
        senderX25519PublicKeyB64?: string | null
        key_agreement?: { x25519_public_key_b64?: string | null; mlkem768_public_key_b64?: string | null }
        context_blocks?: RawBlockWithPolicy[]
        profile_ids?: string[]
        profile_items?: Array<{ profile_id: string; policy_mode?: 'inherit' | 'override'; policy?: { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean } }>
        p2p_endpoint?: string | null
        policy_selections?: { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }
        device_name?: string
        device_role?: 'host' | 'sandbox'
        /**
         * Internal handshakes only — the 6-digit pairing code the user typed in the
         * AcceptHandshakeModal (this device's own code). Must equal the capsule's
         * `receiver_pairing_code` (persisted as `internal_peer_pairing_code` on the
         * record). Required for new internal capsules; ignored for legacy capsules
         * that only carry `internal_peer_device_id`.
         */
        local_pairing_code_typed?: string
        /**
         * Staged Connect offers only — `connect_offer_preview.preview_hash` of the
         * preview the user was shown; consent refuses a different preview. The
         * desktop `handshake:accept` requires it; other callers may omit it.
         */
        expected_preview_hash?: string
      }

      if (!handshake_id || !requested_sharing_mode) {
        return { success: false, error: 'handshake_id and sharing_mode are required' }
      }

      let session: SSOSession
      try { session = requireSession() } catch (err: any) {
        return { success: false, error: err.message }
      }

      let record = getHandshakeRecord(db, handshake_id)
      if (!record) {
        // Phase 4 (Q1): the id may refer to a staged Connect offer — the
        // user's accept IS the consent event; only it creates the record.
        const offer = pendingOfferForHandshake(handshake_id)
        if (offer) {
          const consent = await consentToStagedOffer(
            db,
            offer,
            session,
            typeof acceptExpectedPreviewHash === 'string' ? acceptExpectedPreviewHash : undefined,
          )
          if (!consent.ok) {
            return {
              success: false,
              error: consent.error ?? `Connect offer consent failed: ${consent.reason}`,
              reason: consent.reason,
            }
          }
          record = consent.record
        }
      }
      if (!record) {
        return { success: false, error: 'Handshake not found', reason: ReasonCode.HANDSHAKE_NOT_FOUND }
      }
      if (record.state !== HS.PENDING_ACCEPT && record.state !== HS.PENDING_REVIEW) {
        return { success: false, error: `Handshake is in state ${record.state}, expected PENDING_ACCEPT or PENDING_REVIEW` }
      }
      // Handshake v4: the accept binds the signed initiate; an offer received in the old format
      // has none and cannot be accepted (checked before anything is stored).
      if (!getHandshakePins(db, handshake_id)?.initiate_core_hash) {
        return { success: false, reason: 'HANDSHAKE_V4_REQUIRED', error: 'This offer uses the old handshake format and cannot be accepted. Ask the sender to send a new one.' }
      }

      // LAYER 1 — Receiver email validation (HIGH ASSURANCE)
      const receiverCheck = validateReceiverEmail(record.receiver_email, session.email)
      if (!receiverCheck.valid) {
        return {
          success: false,
          error: receiverCheck.reason ?? 'Handshake rejection: Your authenticated identity does not match the intended recipient.',
          reason: ReasonCode.POLICY_VIOLATION,
        }
      }

      // Clamp sharing_mode: if the initiator did not allow reciprocal, force receive-only
      const sharing_mode: 'receive-only' | 'reciprocal' =
        requested_sharing_mode === 'reciprocal' && !record.reciprocal_allowed
          ? 'receive-only'
          : requested_sharing_mode

      // X25519 preflight (normal only): authoritative same-principal
      // classification is the profile-derived `record.same_principal` (Q9).
      // Same-principal accepts skip this wire check;
      // `ensureKeyAgreementKeys(..., { strictDeviceBoundX25519: true })` may call
      // `getDeviceX25519PublicKey` when the acceptor did not pass a wire key.
      const isInternalRecord = record.same_principal === true
      const x25519WireFromAcceptor = acceptorX25519FromHandshakeAcceptParams(params)
      const has_sender_x25519 = x25519WireFromAcceptor.length > 0
      const decision = isInternalRecord
        ? 'internal_skip_x25519_preflight'
        : has_sender_x25519
          ? 'normal_x25519_ok'
          : 'normal_x25519_reject'
      console.log(
        '[HANDSHAKE][ACCEPT_MODE]',
        JSON.stringify({
          handshake_id,
          record_same_principal: isInternalRecord,
          has_sender_x25519,
          decision,
        }),
      )

      if (!isInternalRecord) {
        if (!has_sender_x25519) {
          logNormalAcceptX25519BindingFailure({
            handshake_id,
            local_role: record.local_role,
            same_principal: record.same_principal === true,
            params,
            ingress: 'handleHandshakeRPC.handshake.accept.preflight',
          })
          return handshakeAcceptMissingX25519Result(handshake_id)
        }
      }

      const initiatorUserId = record.initiator.wrdesk_user_id
      let initiatorEmail = record.initiator.email
      // For same-principal handshakes, initiator email is always the same as session email
      if (!initiatorEmail && record.same_principal === true) {
        initiatorEmail = session.email
      }

      if (record.same_principal === true) {
        const acceptLocalDev = getLocalDeviceIdForRelay()
        if (!acceptLocalDev?.trim()) {
          return {
            success: false,
            error:
              'INTERNAL_ENDPOINT_INCOMPLETE: This device has no coordination identity. Open Settings → Orchestrator mode to check the device configuration.',
          }
        }
        // The initiator side comes from the persisted record — if it's incomplete by
        // the time the acceptor reads it, the bug is upstream (initiate or relay
        // ingestion). Treat as counterparty for messaging so we surface the
        // "internal error, please report" + ERROR log path instead of pointing the
        // accepting user to a Settings screen they can't fix.
        const vInit = validateInternalEndpointFields(
          'sender',
          record.initiator_coordination_device_id,
          record.initiator_device_role,
          record.initiator_device_name,
        )
        if (!vInit.ok) {
          return { success: false, error: formatInternalEndpointValidationFailure(vInit, { call: 'accept', handshake_id }) }
        }
        const vAcc = validateInternalEndpointFields(
          'acceptor',
          acceptLocalDev,
          acceptDeviceRole,
          acceptDeviceName,
        )
        if (!vAcc.ok) {
          return { success: false, error: formatInternalEndpointValidationFailure(vAcc, { call: 'accept', handshake_id }) }
        }
        const pairAcc = validateInternalEndpointPairDistinct(
          {
            deviceId: record.initiator_coordination_device_id!.trim(),
            deviceRole: record.initiator_device_role!,
            computerName: record.initiator_device_name!.trim(),
          },
          {
            deviceId: acceptLocalDev.trim(),
            deviceRole: acceptDeviceRole!,
            computerName: acceptDeviceName!.trim(),
          },
        )
        if (!pairAcc.ok) {
          return { success: false, error: formatInternalEndpointValidationFailure(pairAcc, { call: 'accept', handshake_id }) }
        }
        // Peer-device check.
        //
        // New capsules carry `receiver_pairing_code` (persisted as
        // `internal_peer_pairing_code`) — verify by string-equality against the user's
        // typed code, which must equal this device's own pairing code from
        // orchestratorModeStore. Typing the code is a deliberate UX choice: the user
        // confirms they're on the right device by reading the code from Settings.
        //
        // Legacy capsules (created before the pairing-code refactor) only carry
        // `internal_peer_device_id` — fall back to the original UUID-equality check
        // against the local instance id.
        const expectedReceiverCode = record.internal_peer_pairing_code?.trim() ?? ''
        const localOwnCode = getLocalPairingCode()
        const typedCode = normalizePairingCode(acceptTypedPairingCode ?? null)
        if (expectedReceiverCode) {
          if (!typedCode || !isValidPairingCodeFormat(typedCode)) {
            return {
              success: false,
              error:
                `${INTERNAL_ERROR_CODES.INTERNAL_PAIRING_CODE_INVALID}: Enter the 6-digit pairing code shown in this device's Settings → Orchestrator mode to accept the handshake.`,
            }
          }
          if (typedCode !== expectedReceiverCode) {
            const expectedDisplay = formatPairingCodeForDisplay(expectedReceiverCode)
            const localDisplay = localOwnCode
              ? formatPairingCodeForDisplay(localOwnCode)
              : 'unknown'
            return {
              success: false,
              error:
                `${INTERNAL_ERROR_CODES.INTERNAL_PEER_DEVICE_MISMATCH}: This handshake was sent to a device with pairing code ${expectedDisplay}. This device's code is ${localDisplay}. Open the capsule on the other device.`,
            }
          }
          // Defense in depth: if we know the local pairing code from the orchestrator
          // store, the typed code MUST also equal it. Catches a user who typed the
          // sender's intended code but on the wrong device — same string, different
          // physical machine.
          if (localOwnCode && typedCode !== localOwnCode) {
            const expectedDisplay = formatPairingCodeForDisplay(expectedReceiverCode)
            const localDisplay = formatPairingCodeForDisplay(localOwnCode)
            return {
              success: false,
              error:
                `${INTERNAL_ERROR_CODES.INTERNAL_PEER_DEVICE_MISMATCH}: This handshake was sent to a device with pairing code ${expectedDisplay}. This device's code is ${localDisplay}. Open the capsule on the other device.`,
            }
          }
        } else if (
          record.internal_peer_device_id?.trim() &&
          acceptLocalDev.trim() !== record.internal_peer_device_id.trim()
        ) {
          return {
            success: false,
            error:
              `${INTERNAL_ERROR_CODES.INTERNAL_PEER_DEVICE_MISMATCH}: This capsule was created for a different device. Open it on the device whose pairing code matches the one used to create it.`,
          }
        }

        // ─── Acceptor-side coordination-identity repair ──────────────────
        // Pairing-code-routed initiates carry NO receiver_* fields on the wire
        // (validateInternalInitiateCapsuleWire at internalPersistence.ts:111-121
        // accepts that shape), so buildInitiateRecord (enforcement.ts:695-714)
        // persists `acceptor_coordination_device_id`, `acceptor_device_role`,
        // and `acceptor_device_name` as null. If we let buildAcceptCapsule and
        // submitCapsuleViaRpc proceed against that incomplete record, the
        // ACCEPTED-state row written by the receive pipeline carries
        // `internal_coordination_identity_complete=false`, and the subsequent
        // tryEnqueueContextSync (line 2139, inside the post-accept setImmediate)
        // hits the INTERNAL_RELAY_ENDPOINTS_INCOMPLETE gate at
        // contextSyncEnqueue.ts:91-95 (because internalRelayCapsuleWireOptsFromRecord
        // at internalCoordinationWire.ts:34-40 early-returns null when
        // internal_coordination_identity_complete !== true). The handshake then
        // stalls in ACCEPTED forever.
        //
        // Repair the in-memory record with the local device's coordination
        // identity here — BEFORE buildAcceptCapsule — and persist via
        // updateHandshakeRecord, which auto-runs finalizeInternalHandshakePersistence
        // (db.ts:1639-1640) and flips internal_coordination_identity_complete to
        // true. submitCapsuleViaRpc's downstream buildAcceptRecord
        // (enforcement.ts:720-786) preserves these acceptor_* columns via its
        // `...existing` spread, so the repair survives the ACCEPTED-state write.
        //
        // All three input values are already validated:
        //   - acceptLocalDev:    non-empty per the line 1630-1636 guard above.
        //   - acceptDeviceRole:  validated by validateInternalEndpointFields at 1651.
        //   - acceptDeviceName:  same.
        //
        // Pre-existing non-empty acceptor_* values (legacy UUID-routed initiate
        // path where receiver_* came in on the wire) are preserved — only fill
        // gaps. A mismatch between the persisted value and the local device's
        // identity is logged at WARN; we do not overwrite, because the legacy
        // path's value is the authoritative one signed into the initiate.
        const repairFields = {
          acceptor_coordination_device_id: acceptLocalDev.trim(),
          acceptor_device_role: acceptDeviceRole as 'host' | 'sandbox',
          acceptor_device_name: acceptDeviceName!.trim(),
        }
        const acceptRepairPatch: Partial<HandshakeRecord> = {}
        if (!record.acceptor_coordination_device_id?.trim()) {
          acceptRepairPatch.acceptor_coordination_device_id = repairFields.acceptor_coordination_device_id
        } else if (record.acceptor_coordination_device_id.trim() !== repairFields.acceptor_coordination_device_id) {
          console.warn(
            '[HANDSHAKE-DEBUG] Internal acceptor identity repair: acceptor_coordination_device_id already populated and differs from local device — preserving persisted value',
            { handshake_id, persisted: record.acceptor_coordination_device_id.trim(), local: repairFields.acceptor_coordination_device_id },
          )
        }
        if (!record.acceptor_device_role) {
          acceptRepairPatch.acceptor_device_role = repairFields.acceptor_device_role
        } else if (record.acceptor_device_role !== repairFields.acceptor_device_role) {
          console.warn(
            '[HANDSHAKE-DEBUG] Internal acceptor identity repair: acceptor_device_role already populated and differs — preserving persisted value',
            { handshake_id, persisted: record.acceptor_device_role, local: repairFields.acceptor_device_role },
          )
        }
        if (!record.acceptor_device_name?.trim()) {
          acceptRepairPatch.acceptor_device_name = repairFields.acceptor_device_name
        } else if (record.acceptor_device_name.trim() !== repairFields.acceptor_device_name) {
          console.warn(
            '[HANDSHAKE-DEBUG] Internal acceptor identity repair: acceptor_device_name already populated and differs — preserving persisted value',
            { handshake_id, persisted: record.acceptor_device_name.trim(), local: repairFields.acceptor_device_name },
          )
        }

        if (Object.keys(acceptRepairPatch).length > 0) {
          const repaired: HandshakeRecord = { ...record, ...acceptRepairPatch }
          // updateHandshakeRecord runs finalizeInternalHandshakePersistence
          // (db.ts:1640) which recomputes internal_routing_key and
          // internal_coordination_identity_complete based on the new values.
          // Let DB exceptions propagate — we do NOT want to silently degrade
          // the way the post-submit try/catch at 1984-2018 currently does.
          updateHandshakeRecord(db, repaired)
          const reread = getHandshakeRecord(db, handshake_id)
          if (!reread) {
            return {
              success: false,
              error: 'INTERNAL_IDENTITY_INCOMPLETE',
              detail: { missing: ['record_disappeared_after_repair'] },
            } as any
          }
          record = reread
        }

        // Hard gate: after repair, identity MUST be complete. The only way to
        // reach this branch with completeness still false is if one of the
        // initiator-side fields (initiator_coordination_device_id,
        // initiator_device_role, initiator_device_name) is missing on the
        // persisted record — which means the initiate import was malformed
        // and the renderer needs an explicit failure rather than a silently
        // half-built ACCEPTED row.
        if (!isInternalCoordinationIdentityComplete(record)) {
          const missing: string[] = []
          if (!record.initiator_coordination_device_id?.trim()) missing.push('initiator_coordination_device_id')
          if (!record.acceptor_coordination_device_id?.trim()) missing.push('acceptor_coordination_device_id')
          if (!record.initiator_device_role) missing.push('initiator_device_role')
          if (!record.acceptor_device_role) missing.push('acceptor_device_role')
          if (!record.initiator_device_name?.trim()) missing.push('initiator_device_name')
          if (!record.acceptor_device_name?.trim()) missing.push('acceptor_device_name')
          console.error(
            '[HANDSHAKE] INTERNAL_IDENTITY_INCOMPLETE after acceptor repair — refusing to build accept capsule',
            { handshake_id, missing },
          )
          return {
            success: false,
            error: 'INTERNAL_IDENTITY_INCOMPLETE',
            detail: { missing },
          } as any
        }
      }

      // 1. Query initiator's echoed blocks (from initiate capsule)
      let initiatorBlocks: ContextBlockForCommitment[] = []
      try {
        const stored = queryContextBlocks(db, { handshake_id })
        if (stored.length > 0) {
          initiatorBlocks = stored.map(b => ({
            block_id: b.block_id,
            block_hash: b.block_hash,
            scope_id: b.scope_id ?? undefined,
            type: b.type,
            content: b.payload_ref,
          }))
        }
      } catch {
        /* best-effort */
      }

      // 2. Build receiver's blocks: ad-hoc from client + Vault Profiles (resolved server-side)
      const profileIds = receiverProfileIds ?? receiverProfileItems?.map((i) => i.profile_id) ?? []
      const { blocks: receiverAdhocBlocks, blockPolicyMap: adhocBlockPolicyMap } = buildContextBlocksFromParamsWithPolicy(receiverRawBlocks, undefined)
      const receiverProfileBlocks = resolveProfileIdsToContextBlocks(profileIds, session, handshake_id)
      if (profileIds.length > 0) {
        console.log('[Handshake Accept] Profile resolution:', { profileIds: profileIds.length, profileBlocks: receiverProfileBlocks.length })
      }
      const receiverBlocks = [...receiverAdhocBlocks, ...receiverProfileBlocks]
      for (const b of receiverBlocks) {
        if (!b.scope_id) (b as any).scope_id = 'acceptor'
      }

      // Per-item policy map: adhoc blocks + profile blocks (profile_items zip with resolved blocks)
      const receiverBlockPolicyMap = new Map<string, { ai_processing_mode?: 'none' | 'local_only' | 'internal_and_cloud' } | { cloud_ai?: boolean; internal_ai?: boolean }>(adhocBlockPolicyMap)
      if (receiverProfileItems?.length && receiverProfileItems.length === receiverProfileBlocks.length) {
        for (let i = 0; i < receiverProfileBlocks.length; i++) {
          const item = receiverProfileItems[i]
          if (item?.policy_mode === 'override' && item?.policy) {
            receiverBlockPolicyMap.set(receiverProfileBlocks[i].block_id, item.policy)
          }
        }
      }

      // 3. Merge: initiator echoed + receiver's new blocks. Commitment covers all.
      const acceptContextBlocks = [...initiatorBlocks, ...receiverBlocks]
      const { computeContextCommitment: computeCommitment } = await import('./contextCommitment')
      const acceptContextCommitment = acceptContextBlocks.length > 0 ? computeCommitment(acceptContextBlocks) : null

      const acceptP2PConfig = getP2PConfig(db)
      const acceptLocalEndpoint = acceptP2PConfig.local_p2p_endpoint ?? (typeof process !== 'undefined' ? (process as any).env?.BEAP_P2P_ENDPOINT : null) ?? null
      const p2pEndpoint = p2pEndpointParam ?? getEffectiveRelayEndpoint(acceptP2PConfig, acceptLocalEndpoint) ?? (typeof process !== 'undefined' ? (process as any).env?.BEAP_P2P_ENDPOINT : null) ?? null
      const p2pAuthToken = p2pEndpoint ? randomUUID() : null

      let acceptKeyAgreementRaw: BeapKeyAgreementMaterial
      try {
        acceptKeyAgreementRaw = await ensureKeyAgreementKeys(
          {
            sender_x25519_public_key_b64: acceptorX25519FromHandshakeAcceptParams(params),
            sender_mlkem768_public_key_b64: (params as any).senderMlkem768PublicKeyB64 ?? (params as any).key_agreement?.mlkem768_public_key_b64,
          },
          {
            strictDeviceBoundX25519: record.same_principal === true,
            forbidEphemeralX25519ForNormalAccept: record.same_principal !== true,
            normalAcceptX25519BindingDiag:
              record.same_principal !== true
                ? {
                    handshake_id,
                    local_role: record.local_role,
                    same_principal: record.same_principal === true,
                    rawParams: params,
                    ingress: 'handleHandshakeRPC.handshake.accept.ensureKeyAgreementKeys',
                  }
                : undefined,
          },
        )
      } catch (e) {
        if (e instanceof BoundKeyAgreementError) {
          return {
            type: 'handshake-accept-result',
            success: false,
            error: e.message,
            code: e.code,
            handshake_id,
            email_sent: false,
            email_error: undefined,
            local_result: { success: false, error: e.message },
            context_sync_status: 'skipped',
            electronGeneratedMlkemSecret: null,
            message: undefined,
          }
        }
        throw e
      }
      // Override ML-KEM secret with caller-provided value so it gets persisted in the DB record.
      const acceptCallerMlkemSecret = (params as any).senderMlkem768SecretKeyB64?.trim() || null
      const acceptKeyAgreement = acceptCallerMlkemSecret
        ? { ...acceptKeyAgreementRaw, sender_mlkem768_secret_key_b64: acceptCallerMlkemSecret }
        : acceptKeyAgreementRaw

      console.log('[HANDSHAKE-ACCEPT] Key agreement for accept capsule:', {
        handshake_id,
        hasX25519: !!acceptKeyAgreement.sender_x25519_public_key_b64?.trim(),
        x25519Len: acceptKeyAgreement.sender_x25519_public_key_b64?.length ?? 0,
        hasMlkem: !!acceptKeyAgreement.sender_mlkem768_public_key_b64?.trim(),
        mlkemLen: acceptKeyAgreement.sender_mlkem768_public_key_b64?.length ?? 0,
      })

      console.log('[HANDSHAKE-ACCEPT-BUILD] Keys going into accept capsule:', {
        x25519: acceptKeyAgreement.sender_x25519_public_key_b64?.substring(0, 20) || 'MISSING',
        x25519Len: acceptKeyAgreement.sender_x25519_public_key_b64?.length || 0,
        mlkem: acceptKeyAgreement.sender_mlkem768_public_key_b64?.substring(0, 20) || 'MISSING',
        mlkemLen: acceptKeyAgreement.sender_mlkem768_public_key_b64?.length || 0,
      })

      const { capsule, keypair } = buildAcceptCapsule(session, {
        handshake_id,
        initiatorUserId,
        initiatorEmail,
        sharing_mode,
        context_blocks: acceptContextBlocks,
        context_commitment: acceptContextCommitment,
        initiator_capsule_hash: record.last_capsule_hash_received,
        ...(p2pEndpoint ? { p2p_endpoint: p2pEndpoint } : {}),
        ...(p2pAuthToken ? { p2p_auth_token: p2pAuthToken } : {}),
        sender_x25519_public_key_b64: acceptKeyAgreement.sender_x25519_public_key_b64,
        sender_mlkem768_public_key_b64: acceptKeyAgreement.sender_mlkem768_public_key_b64,
        // Phase 2: initiator full-claim identity for the signed core's initiator_id.
        initiatorIdentity: record.initiator ?? null,
        initiatorCoordinationDeviceId: record.initiator_coordination_device_id?.trim() ?? undefined,
        isInternalHandshake: record.same_principal === true,
        ...(record.same_principal === true
          ? {
              senderDeviceRole: acceptDeviceRole,
              senderComputerName: acceptDeviceName,
              receiverDeviceRole: record.initiator_device_role ?? undefined,
              receiverComputerName: record.initiator_device_name?.trim() ?? undefined,
            }
          : {}),
      })
      console.log('[ACCEPT-1] Accept capsule built for:', handshake_id)
      updateHandshakeSigningKeys(db, handshake_id, {
        local_public_key: keypair.publicKey,
        local_private_key: keypair.privateKey,
      })

      const recBeapMerge = getHandshakeRecord(db, handshake_id)
      if (recBeapMerge) {
        updateHandshakeRecord(db, {
          ...recBeapMerge,
          local_x25519_private_key_b64:
            acceptKeyAgreement.sender_x25519_private_key_b64 ?? recBeapMerge.local_x25519_private_key_b64 ?? null,
          local_x25519_public_key_b64: acceptKeyAgreement.sender_x25519_public_key_b64,
          local_mlkem768_secret_key_b64:
            acceptKeyAgreement.sender_mlkem768_secret_key_b64 ?? recBeapMerge.local_mlkem768_secret_key_b64 ?? null,
          local_mlkem768_public_key_b64: acceptKeyAgreement.sender_mlkem768_public_key_b64,
        })
      }

      // 4. Store initiator block stubs (content NULL, status pending) + receiver blocks (content + pending_delivery)
      const hasAcceptPolicy = acceptPolicySelections && (
        (acceptPolicySelections as { ai_processing_mode?: string }).ai_processing_mode !== undefined ||
        (acceptPolicySelections as { cloud_ai?: boolean }).cloud_ai !== undefined ||
        (acceptPolicySelections as { internal_ai?: boolean }).internal_ai !== undefined
      )
      if (hasAcceptPolicy) {
        updateHandshakePolicySelections(db, handshake_id, acceptPolicySelections!)
      }
      const relationshipId = deriveRelationshipId(
        initiatorUserId,
        session.wrdesk_user_id,
        initiatorUserId === session.wrdesk_user_id ? handshake_id : undefined,
      )
      const baseline = hasAcceptPolicy
        ? baselineFromPolicySelections(acceptPolicySelections, record.effective_policy)
        : baselineFromHandshake(record)

      const buildGovernanceForInitiatorBlock = (b: { block_id: string; type: string; scope_id?: string | null }): ContextItemGovernance => {
        const isMsg = b.type === 'message' || b.block_id?.startsWith('ctx-msg')
        if (isMsg) {
          return createMessageGovernance({
            publisher_id: initiatorUserId,
            sender_wrdesk_user_id: initiatorUserId,
          })
        }
        return createDefaultGovernance({
          origin: 'remote_peer',
          usage_policy: { ...baseline },
          provenance: { publisher_id: initiatorUserId, sender_wrdesk_user_id: initiatorUserId },
        })
      }

      const buildGovernanceForReceiverBlock = (b: { block_id: string; type: string; scope_id?: string | null; profileSensitive?: boolean }): ContextItemGovernance => {
        const isMsg = b.type === 'message' || b.block_id?.startsWith('ctx-msg')
        if (isMsg) {
          return createMessageGovernance({
            publisher_id: session.wrdesk_user_id,
            sender_wrdesk_user_id: session.wrdesk_user_id,
          })
        }
        // Per-item policy: override wins over global default (Phase 2)
        const itemPolicy = receiverBlockPolicyMap.get(b.block_id)
        const effectiveBaseline = itemPolicy
          ? baselineFromPolicySelections(itemPolicy, record.effective_policy)
          : baseline
        const usagePolicy: UsagePolicy = {
          ...effectiveBaseline,
          ...((b as any).profileSensitive === true ? { sensitive: true } : {}),
        }
        return createDefaultGovernance({
          origin: 'local',
          usage_policy: usagePolicy,
          provenance: { publisher_id: session.wrdesk_user_id, sender_wrdesk_user_id: session.wrdesk_user_id },
        })
      }

      for (const block of initiatorBlocks) {
        insertContextStoreEntry(db, {
          block_id: block.block_id,
          block_hash: block.block_hash,
          handshake_id: handshake_id,
          relationship_id: relationshipId,
          scope_id: block.scope_id ?? null,
          publisher_id: initiatorUserId,
          type: block.type,
          content: null,
          status: 'pending',
          valid_until: null,
          ingested_at: null,
          superseded: 0,
          governance_json: JSON.stringify(buildGovernanceForInitiatorBlock(block)),
        })
      }
      for (const block of receiverBlocks) {
        const contentStr = typeof block.content === 'string' ? block.content : JSON.stringify(block.content)
        insertContextStoreEntry(db, {
          block_id: block.block_id,
          block_hash: block.block_hash,
          handshake_id: handshake_id,
          relationship_id: relationshipId,
          scope_id: block.scope_id ?? null,
          publisher_id: session.wrdesk_user_id,
          type: block.type,
          content: contentStr,
          status: 'pending_delivery',
          valid_until: null,
          ingested_at: null,
          superseded: 0,
          governance_json: JSON.stringify(buildGovernanceForReceiverBlock(block)),
        })
      }

      // Handshake v4: sign the accept (binds the initiate hash pinned at consent). The sent chain
      // and this side's kids are recorded before the local self-ingest, which recognises the
      // accept as our own by its kid and keeps the received chain at the initiate.
      let v4Accept
      try {
        v4Accept = emitHandshakeV4(db, capsule)
      } catch (err) {
        if (err instanceof HandshakeEmitError) {
          // e.g. an offer received in the old format: there is no signed initiate to bind.
          return { success: false, reason: 'HANDSHAKE_V4_REQUIRED', error: err.code }
        }
        throw err
      }
      commitSentV4(db, v4Accept)

      let emailResult: any = null
      if (fromAccountId && initiatorEmail) {
        emailResult = await sendCapsuleViaEmail(fromAccountId, initiatorEmail, v4Accept.wire)
      }

      const localResult = await submitCapsuleViaRpc(v4Accept.wire, db, session)
      console.log('[ACCEPT-2] submitCapsuleViaRpc result:', JSON.stringify(localResult))

      const postAcceptRecord = localResult.success && db ? getHandshakeRecord(db, handshake_id) : null
      console.log(
        '[HANDSHAKE-DEBUG] Accept completed for',
        handshake_id,
        '- state:',
        postAcceptRecord?.state ?? '(no record)',
        'localResult.success:',
        localResult.success,
      )

      if (localResult.success && db) {
        if (profileIds.length > 0) {
          try {
            attachHandshakeProfilesAndSyncScope(db, handshake_id, profileIds)
          } catch (e) {
            console.warn('[HANDSHAKE] Could not mirror handshake confidentiality scope on accept:', e)
          }
        }
        try {
          const accCoordDev = getLocalDeviceIdForRelay()
          if (record.same_principal === true && accCoordDev?.trim()) {
            db.prepare(`
            UPDATE handshakes
            SET acceptor_device_name = ?,
                acceptor_device_role = ?,
                acceptor_coordination_device_id = ?
            WHERE handshake_id = ?
          `).run(
            acceptDeviceName || null,
            acceptDeviceRole || null,
            accCoordDev.trim(),
            handshake_id,
          )
          } else if (acceptDeviceName || acceptDeviceRole) {
            db.prepare(`
            UPDATE handshakes
            SET acceptor_device_name = ?,
                acceptor_device_role = ?
            WHERE handshake_id = ?
          `).run(acceptDeviceName || null, acceptDeviceRole || null, handshake_id)
          }
        } catch (e) {
          console.warn('Could not save acceptor device metadata:', e)
        }
        // Refresh record from DB after accept ingest (captures p2p_endpoint update + internal routing flags)
        const refreshed = getHandshakeRecord(db, handshake_id)
        if (refreshed) {
          record = refreshed
          refreshInternalHandshakePersistenceFlags(db, handshake_id)
          record = getHandshakeRecord(db, handshake_id) ?? record
        }
      }

      // For same-principal handshakes, initiator email is always the same as session email
      if (!initiatorEmail && record.same_principal === true) {
        initiatorEmail = session.email
      }

      const _acceptPostP2pCfg = db ? getP2PConfig(db) : null
      const use_coordination_flag = !!getP2PConfig(db).use_coordination
      const _acceptWillScheduleRelay =
        !!(localResult.success && (p2pAuthToken || _acceptPostP2pCfg?.use_coordination) && initiatorEmail)
      console.log('[HANDSHAKE-DEBUG] Post-accept relay branch:', {
        handshake_id,
        willScheduleSetImmediate: _acceptWillScheduleRelay,
        localResultSuccess: localResult.success,
        hasP2pAuthToken: !!p2pAuthToken,
        use_coordination: !!_acceptPostP2pCfg?.use_coordination,
        hasInitiatorEmail: !!initiatorEmail,
        recordP2pEndpoint: record.p2p_endpoint?.trim() ? '(set)' : '(empty)',
      })

      console.log('[ACCEPT-3] Gate values:', {
        success: localResult?.success,
        p2pAuthToken: p2pAuthToken ? 'SET' : 'NULL',
        use_coordination: use_coordination_flag,
        initiatorEmail: initiatorEmail || 'NULL',
        p2p_endpoint: record?.p2p_endpoint || 'NULL',
        same_principal: record?.same_principal === true,
        handshake_id,
      })

      if (localResult.success && (p2pAuthToken || getP2PConfig(db).use_coordination) && initiatorEmail) {
        setImmediate(async () => {
          console.log('[ACCEPT-4] setImmediate RUNNING for:', handshake_id)
          console.log('[HANDSHAKE-DEBUG] setImmediate(post-accept relay) started for', handshake_id)
          const p2pConfig = getP2PConfig(db)
          const regUserIds = coordinationRegistryUserIdsForSession(session, {
            same_principal: record.same_principal === true,
            initiator: record.initiator,
            acceptor: record.acceptor,
          })
          console.log('[ACCEPT-RELAY-REG]', {
            initiator_user_id: regUserIds.initiator_user_id,
            acceptor_user_id: regUserIds.acceptor_user_id,
            same_principal: regUserIds.initiator_user_id === regUserIds.acceptor_user_id,
            internal_handshake: record.same_principal === true,
            p2p_endpoint: record.p2p_endpoint,
            initiatorEmail: initiatorEmail,
          })
          console.log('[ACCEPT-5] About to register with relay')
          const acceptLocalDeviceId = getLocalDeviceIdForRelay()
          const regResult = p2pConfig.use_coordination
            ? await registerHandshakeWithRelay(db, handshake_id, p2pAuthToken ?? '', initiatorEmail, _getOidcToken, {
                initiator_user_id: regUserIds.initiator_user_id,
                acceptor_user_id: regUserIds.acceptor_user_id,
                initiator_email: initiatorEmail,
                acceptor_email: session.email,
                same_principal: record.same_principal === true,
                ...(acceptLocalDeviceId ? { acceptor_device_id: acceptLocalDeviceId } : {}),
                ...(record.initiator_coordination_device_id?.trim()
                  ? { initiator_device_id: record.initiator_coordination_device_id.trim() }
                  : {}),
              })
            : await registerHandshakeWithRelay(db, handshake_id, p2pAuthToken ?? '', initiatorEmail)
          console.log('[ACCEPT-6] Relay registration result:', JSON.stringify(regResult))
          if (!regResult.success) {
            console.error('[HANDSHAKE] Relay registration failed on accept:', regResult.error, '— handshake_id:', handshake_id)
            if (record.same_principal === true) {
              const reason = regResult.error ?? 'RELAY_REGISTRATION_FAILED'
              try {
                updateHandshakeContextSyncPending(db, handshake_id, true)
              } catch (e: any) {
                console.warn('[HANDSHAKE] Failed to set context_sync_pending after relay reg failure:', e?.message ?? e)
              }
              console.log(
                '[HANDSHAKE][INTERNAL_CONTEXT_SYNC_DEFERRED]',
                JSON.stringify({ handshake_id, reason }),
              )
              setImmediate(() => {
                retryDeferredInitialContextSyncForInternalHandshake(db, handshake_id, session, _getOidcToken)
              })
            } else {
              console.log(
                '[HANDSHAKE-DEBUG] Relay registration failed — skipping accept enqueue and context_sync for',
                handshake_id,
              )
            }
            return
          }
          console.log('[HANDSHAKE] Relay registration succeeded on accept:', handshake_id)
          /* Trigger: post-accept relay register-handshake 200 — may unblock a prior deferred initial context_sync for this id. */
          retryDeferredInitialContextSyncForInternalHandshake(db, handshake_id, session, _getOidcToken)
          // Enqueue accept capsule for relay delivery to initiator.
          //
          // The wire `p2p_endpoint` from the initiate is a routing hint, not a
          // hard requirement: coordination mode actually delivers via the local
          // `coordination_url`/beap/capsule (see processOutboundQueue). If the
          // initiator's wire didn't carry `p2p_endpoint` (e.g. coordination
          // wasn't yet configured at initiate time, or the field was stripped
          // somewhere upstream), the accept capsule must STILL be enqueued so
          // the roundtrip can complete — otherwise the initiator never learns
          // about the acceptance and the handshake silently dies in
          // PENDING_ACCEPT forever. Synthesise the coordination URL here as a
          // safe fallback so that condition cannot break the roundtrip.
          const recordedTargetEndpoint = record.p2p_endpoint?.trim()
          const coordinationFallbackEndpoint =
            !recordedTargetEndpoint && p2pConfig.use_coordination && p2pConfig.coordination_url?.trim()
              ? `${normalizeCoordinationUrlForLocalDial(p2pConfig.coordination_url.trim()).replace(/\/$/, '')}/beap/capsule`
              : null
          const targetEndpoint = recordedTargetEndpoint || coordinationFallbackEndpoint
          if (targetEndpoint) {
            if (!recordedTargetEndpoint && coordinationFallbackEndpoint) {
              console.warn(
                '[HANDSHAKE-DEBUG] record.p2p_endpoint empty — falling back to coordination URL for accept relay:',
                handshake_id,
                'fallback:',
                coordinationFallbackEndpoint,
              )
            }
            try {
              console.log('[ACCEPT-7] Enqueue target:', targetEndpoint)
              console.log('[HANDSHAKE-DEBUG] Enqueueing accept capsule for relay delivery', handshake_id, 'target:', targetEndpoint)
              const enqAccept = enqueueOutboundCapsule(db, handshake_id, targetEndpoint, v4Accept.wire)
              if (!enqAccept.enqueued) {
                console.warn(
                  '[HANDSHAKE] Accept capsule enqueue blocked by internal relay guard:',
                  enqAccept.message,
                )
              } else {
                console.log('[HANDSHAKE-DEBUG] Accept capsule enqueued, calling processOutboundQueue', handshake_id)
              }
            } catch (err: any) {
              console.warn('[P2P] Enqueue accept capsule failed:', err?.message)
              console.log('[HANDSHAKE-DEBUG] Accept capsule enqueue threw:', err?.message)
            }
          } else {
            console.warn(
              '[HANDSHAKE-DEBUG] Skipping accept capsule enqueue — no record.p2p_endpoint AND no coordination_url configured. Initiator will NOT receive the accept; the handshake will stall.',
              handshake_id,
            )
          }
          // Enqueue context_sync AFTER the accept so the initiator always receives
          // the accept capsule first. The accept updates counterparty_public_key on the
          // initiator's record; if context_sync arrives first, the signature check fails.
          console.log('[ACCEPT-8] About to tryEnqueueContextSync')
          console.log('[HANDSHAKE-DEBUG] Calling tryEnqueueContextSync after accept', handshake_id)
          const contextResult = tryEnqueueContextSync(db, handshake_id, session, {
            lastCapsuleHash: v4Accept.coreHash,
          })
          console.log('[ACCEPT-9] Context sync result:', JSON.stringify(contextResult))
          console.log('[HANDSHAKE-DEBUG] tryEnqueueContextSync result:', handshake_id, contextResult)
          if (contextResult.success) {
            console.log('[ACCEPT-10] Processing outbound queue')
            console.log('[HANDSHAKE-DEBUG] processOutboundQueue starting (coordination path)', handshake_id)
            processOutboundQueue(db, _getOidcToken)
              .then(() => console.log('[HANDSHAKE-DEBUG] processOutboundQueue settled (coordination path)', handshake_id))
              .catch((e) => {
                console.log('[HANDSHAKE-DEBUG] processOutboundQueue rejected (coordination path)', handshake_id, e)
                logProcessOutboundQueueFailure(`handshake.accept.coordination[${handshake_id}]`, e)
              })
            // Replay any context_sync that arrived before the accept was processed (acceptor path).
            // The initiator's context_sync may have been buffered because our record didn't have
            // counterparty_public_key yet. Now that we've accepted, replay it immediately.
            replayBufferedContextSync(handshake_id, db, session, _getOidcToken)
          } else if (contextResult.reason === 'VAULT_LOCKED') {
            // Already deferred — will be retried when vault is unlocked
            console.log('[HANDSHAKE-DEBUG] context_sync deferred — vault locked', handshake_id)
          } else if (contextResult.reason === 'INTERNAL_RELAY_ENDPOINTS_INCOMPLETE') {
            // context_sync_pending=1 (set in tryEnqueue) — P2P startup / completePending will retry
            console.log('[HANDSHAKE-DEBUG] context_sync deferred — internal relay endpoints incomplete', handshake_id)
          } else {
            console.warn('[P2P] context_sync enqueue skipped after accept:', contextResult.reason)
          }
        })
      } else {
        console.log('[ACCEPT-SKIP] Post-accept flow NOT scheduled. Reason:', {
          success: localResult?.success,
          hasAuth: !!(p2pAuthToken || getP2PConfig(db).use_coordination),
          hasEmail: !!initiatorEmail,
          handshake_id,
        })
        if (localResult.success && db) {
          console.log('[HANDSHAKE-DEBUG] Post-accept setImmediate NOT scheduled — check p2p token, coordination, initiatorEmail', {
            handshake_id,
            p2pAuthToken: !!p2pAuthToken,
            use_coordination: getP2PConfig(db).use_coordination,
            initiatorEmail: initiatorEmail || '(missing)',
          })
        }
      }

      // Auto-trigger P2P context-sync: enqueue when ACCEPTED, or defer if vault locked
      let contextSyncStatus: 'sent' | 'vault_locked' | 'skipped' = 'skipped'
      let context_sync_user_state: string | undefined
      let context_sync_user_message: string | undefined
      if (localResult.success && db) {
        // NOTE: for coordination mode, context_sync is enqueued inside the setImmediate above
        // (after the accept capsule) to guarantee ordering. Here we only handle non-coordination
        // mode (direct P2P) or when relay registration is not applicable.
        if (!getP2PConfig(db).use_coordination) {
          console.log('[HANDSHAKE-DEBUG] Non-coordination path: tryEnqueueContextSync from accept handler', handshake_id)
          const contextResult = tryEnqueueContextSync(db, handshake_id, session, {
            lastCapsuleHash: v4Accept.coreHash,
          })
          contextSyncStatus = contextResult.success ? 'sent' : (contextResult.reason === 'VAULT_LOCKED' ? 'vault_locked' : 'skipped')
          if (!contextResult.success && contextResult.userVisible === true) {
            context_sync_user_state = contextResult.state
            context_sync_user_message = contextResult.message
          }
          if (contextResult.success) {
            setImmediate(() => {
              console.log('[HANDSHAKE-DEBUG] processOutboundQueue (non-coordination) scheduled', handshake_id)
              processOutboundQueue(db, _getOidcToken)
                .then(() => console.log('[HANDSHAKE-DEBUG] processOutboundQueue settled (non-coordination)', handshake_id))
                .catch((e) => {
                  console.log('[HANDSHAKE-DEBUG] processOutboundQueue rejected (non-coordination)', handshake_id, e)
                  logProcessOutboundQueueFailure(`handshake.accept.direct_p2p[${handshake_id}]`, e)
                })
            })
          }
        } else {
          // Coordination: tryEnqueueContextSync runs inside setImmediate (after accept + relay
          // registration). Result is unknown here — do not report 'sent'. DB defers with
          // context_sync_pending when vault is locked or INTERNAL_RELAY_ENDPOINTS_INCOMPLETE.
          contextSyncStatus = 'skipped'
          console.log(
            '[HANDSHAKE-DEBUG] Coordination mode: context_sync is attempted asynchronously after accept; check context_sync_pending on the row for deferrals',
            handshake_id,
          )
          if (localResult.success) {
            context_sync_user_state = context_sync_user_state ?? 'completion_pending'
            context_sync_user_message =
              context_sync_user_message ??
              'Secure exchange may still finish in the background (context sync). Unlock your vault when ready if this handshake stalls.'
          }
        }
      }

      // When ensureKeyAgreementKeys generated the ML-KEM keypair as a fallback (extension did not
      // provide senderMlkem768PublicKeyB64, e.g. PQ service was unavailable at accept time),
      // the secret is stored in the Electron DB but was never given to the extension.
      // Return it here so the extension can persist it via storeLocalMlkemSecret(handshakeId, secret).
      // The extension MUST store this before any inbound qBEAP can be decrypted.
      const electronGeneratedMlkemSecret =
        acceptKeyAgreement.sender_mlkem768_secret_key_b64 ?? null

      return {
        type: 'handshake-accept-result',
        success: localResult.success,
        handshake_id,
        email_sent: emailResult?.success ?? false,
        email_error: emailResult?.error,
        local_result: localResult,
        context_sync_status: contextSyncStatus,
        // Non-null only when Electron generated the ML-KEM keypair (fallback path).
        // Null when extension provided its own ML-KEM public key (normal path — extension already has the secret).
        electronGeneratedMlkemSecret,
        message: contextSyncStatus === 'vault_locked'
          ? 'Handshake accepted. Unlock your vault to complete the secure exchange.'
          : contextSyncStatus === 'sent'
            ? 'Handshake accepted. Completing exchange...'
            : context_sync_user_message,
        /** Additive UX: explicit pending/retry semantics without changing legacy `context_sync_status` values. */
        context_sync_user_state,
        context_sync_user_message:
          context_sync_user_message ??
          (contextSyncStatus === 'vault_locked'
            ? 'Context sync is waiting for secure vault access.'
            : undefined),
      }
    }

    case 'handshake.refresh': {
      const { handshake_id, context_block_proofs, fromAccountId, rotate_keys } = params as {
        handshake_id: string
        context_block_proofs?: ContextBlockProof[]
        fromAccountId: string
        /** Handshake v4 key rotation carried by this refresh (design 3.3). */
        rotate_keys?: 'sig' | 'kem' | 'both'
      }
      if (rotate_keys !== undefined && rotate_keys !== 'sig' && rotate_keys !== 'kem' && rotate_keys !== 'both') {
        return { success: false, error: 'rotate_keys must be sig, kem or both' }
      }

      if (!handshake_id) {
        return { success: false, error: 'handshake_id is required' }
      }

      let session: SSOSession
      try { session = requireSession() } catch (err: any) {
        return { success: false, error: err.message }
      }

      const record = getHandshakeRecord(db, handshake_id)
      if (!record) {
        return { success: false, error: 'Handshake not found', reason: ReasonCode.HANDSHAKE_NOT_FOUND }
      }
      const refreshActiveCheck = diagnoseHandshakeInactive(db, handshake_id, new Date())
      if (!refreshActiveCheck.active) {
        return { success: false, error: refreshActiveCheck.reason }
      }

      const counterpartyUserId = record.initiator.wrdesk_user_id === session.wrdesk_user_id
        ? record.acceptor!.wrdesk_user_id
        : record.initiator.wrdesk_user_id
      const counterpartyEmail = getCounterpartyEmail(record, session)

      const localPub = record.local_public_key ?? ''
      const localPriv = record.local_private_key ?? ''
      if (!localPub || !localPriv) {
        return { success: false, error: 'Handshake signing keys not found. Re-accept the handshake to enable signatures.' }
      }
      let refreshLocalDev: string | undefined
      try {
        refreshLocalDev = getLocalDeviceIdForRelay()
      } catch {
        refreshLocalDev = undefined
      }
      const refreshInternalWire = internalRelayCapsuleWireOptsFromRecord(record, refreshLocalDev)
      if (record.same_principal === true && getP2PConfig(db).use_coordination && !refreshInternalWire) {
        return {
          success: false,
          error:
            'INTERNAL_RELAY_ENDPOINTS_INCOMPLETE: cannot refresh over coordination without both device ids on the handshake record',
        }
      }
      const capsule = buildRefreshCapsule(session, {
        handshake_id,
        counterpartyUserId,
        counterpartyEmail,
        last_seq_sent: record.last_seq_sent ?? 0,
        last_seq_received: record.last_seq_received,
        last_capsule_hash_received: record.last_capsule_hash_received,
        context_block_proofs: context_block_proofs ?? [],
        local_public_key: localPub,
        local_private_key: localPriv,
        localHandshakeRole: record.local_role,
        counterpartyIdentity: record.local_role === 'initiator' ? record.acceptor : record.initiator,
        ...(record.local_p2p_auth_token?.trim() ? { p2p_auth_token: record.local_p2p_auth_token.trim() } : {}),
        ...(refreshInternalWire ?? {}),
      })

      // Handshake v4: signed wire, next link of this side's chain. The capsule is not fed to the
      // local pipeline (it is our own; it would never verify against the peer's pinned keys).
      // A rotation becomes current on this side only once the refresh has left (commitSentV4).
      const v4Refresh = emitHandshakeV4(db, capsule, {
        rotate: rotate_keys ? { sig: rotate_keys !== 'kem', kem: rotate_keys !== 'sig' } : undefined,
      })
      let emailResult: any = null
      let localResult: { success: boolean; error?: string }
      if (fromAccountId && counterpartyEmail) {
        emailResult = await sendCapsuleViaEmail(fromAccountId, counterpartyEmail, v4Refresh.wire)
        if (emailResult?.success) commitSentV4(db, v4Refresh)
        localResult = emailResult?.success ? { success: true } : { success: false, error: emailResult?.error ?? 'Email delivery failed' }
      } else {
        // No mail account: the peer's P2P endpoint or the coordination relay.
        const q = enqueueV4ToPeer(db, record, v4Refresh)
        localResult = q.enqueued ? { success: true } : { success: false, error: q.error }
      }

      return {
        type: 'handshake-refresh-result',
        success: localResult.success,
        handshake_id,
        capsule_hash: v4Refresh.coreHash,
        ...(v4Refresh.rotation ? { rotated: { sig: !!v4Refresh.rotation.next_sig, kem: !!v4Refresh.rotation.new_kem } } : {}),
        email_sent: emailResult?.success ?? false,
        email_error: emailResult?.error,
        local_result: localResult,
      }
    }

    // Phase 3: sender auto-delivers content after handshake confirmed
    case 'handshake.sendContextDelivery': {
      const { handshakeId } = params as { handshakeId: string }
      if (!handshakeId) return { success: false, error: 'handshakeId required' }
      if (!db) return { success: false, error: 'Vault locked' }

      let session: SSOSession
      try { session = requireSession() } catch (err: any) {
        return { success: false, error: err.message }
      }

      const contextDeliveryActiveCheck = diagnoseHandshakeInactive(db, handshakeId, new Date())
      if (!contextDeliveryActiveCheck.active) {
        return { success: false, error: contextDeliveryActiveCheck.reason }
      }
      const record = getHandshakeRecord(db, handshakeId)
      if (!record) {
        return { success: false, error: 'Handshake not found' }
      }

      const pending = getContextStoreByHandshake(db, handshakeId, 'pending_delivery')
      if (pending.length === 0) {
        return { success: true, delivered: 0 }
      }

      const { computeContextCommitment: computeCommitment } = await import('./contextCommitment')
      const deliveryBlocks = pending.map(b => ({
        block_id: b.block_id,
        block_hash: b.block_hash,
        type: b.type,
        content: b.content ?? '',
        scope_id: b.scope_id ?? undefined,
      }))
      const contextCommitment = computeCommitment(deliveryBlocks)

      const deliveryCapsule = {
        schema_version: 2 as const,
        capsule_type: 'context_delivery' as const,
        handshake_id: handshakeId,
        relationship_id: record.relationship_id,
        sender_id: session.wrdesk_user_id,
        context_blocks: deliveryBlocks,
        context_commitment: contextCommitment,
        timestamp: new Date().toISOString(),
      }

      updateContextStoreStatusBulk(db, handshakeId, 'pending_delivery', 'delivered')

      return {
        success: true,
        delivered: pending.length,
        delivery_capsule: deliveryCapsule,
      }
    }

    // Phase 3: receiver ingests content from context_delivery capsule
    case 'handshake.receiveContextDelivery': {
      const { handshakeId, context_blocks: deliveredBlocks } = params as {
        handshakeId: string
        context_blocks: Array<{
          block_id: string
          block_hash: string
          type: string
          content: string
          scope_id?: string
        }>
      }

      if (!handshakeId || !Array.isArray(deliveredBlocks)) {
        return { success: false, error: 'handshakeId and context_blocks required' }
      }
      if (!db) return { success: false, error: 'Vault locked' }

      const receiveDeliveryActiveCheck = diagnoseHandshakeInactive(db, handshakeId, new Date())
      if (!receiveDeliveryActiveCheck.active) {
        return {
          success: false,
          error: `${receiveDeliveryActiveCheck.reason} — content delivery rejected`,
        }
      }
      const record = getHandshakeRecord(db, handshakeId)
      if (!record) {
        return { success: false, error: 'Handshake not found' }
      }

      const proofs = getContextStoreByHandshake(db, handshakeId, 'pending')
      const proofMap = new Map(proofs.map(p => [p.block_id, p.block_hash]))

      const { createHash } = await import('crypto')
      const ingested: string[] = []
      const rejected: Array<{ block_id: string; reason: string }> = []

      for (const block of deliveredBlocks) {
        // Verify block_id exists in handshake commitments
        const expectedHash = proofMap.get(block.block_id)
        if (!expectedHash) {
          rejected.push({ block_id: block.block_id, reason: 'block_id not in handshake commitments' })
          continue
        }

        // Verify SHA-256(content) matches block_hash from handshake
        const contentHash = createHash('sha256')
          .update(typeof block.content === 'string' ? block.content : JSON.stringify(block.content), 'utf8')
          .digest('hex')

        if (contentHash !== expectedHash) {
          rejected.push({ block_id: block.block_id, reason: 'content hash mismatch — tampered' })
          continue
        }

        if (contentHash !== block.block_hash) {
          rejected.push({ block_id: block.block_id, reason: 'declared block_hash mismatch' })
          continue
        }

        // Hash verified — ingest content
        updateContextStoreStatus(
          db, block.block_id, handshakeId, 'received',
          typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
        )
        ingested.push(block.block_id)
      }

      return {
        success: rejected.length === 0,
        ingested: ingested.length,
        rejected,
      }
    }

    case 'handshake.semanticSearch': {
      const { query, scope, limit } = params ?? {}
      if (!db) {
        return { success: false, error: 'vault_locked' }
      }
      const vs = (globalThis as any).__og_vault_service_ref as { getEmbeddingService?: () => any } | undefined
      const embeddingService = vs?.getEmbeddingService?.()
      const filter: { relationship_id?: string; handshake_id?: string } = {}
      if (typeof scope === 'string') {
        if (scope.startsWith('hs-')) filter.handshake_id = scope
        else if (scope.startsWith('rel-')) filter.relationship_id = scope
      }
      // Fallback scope: when no handshake selected, use most recent handshake with context
      if (!filter.handshake_id && !filter.relationship_id && (scope === 'context-graph' || scope === 'all')) {
        try {
          const row = db.prepare(
            `SELECT c.handshake_id FROM context_blocks c
             INNER JOIN handshakes h ON h.handshake_id = c.handshake_id
             WHERE h.state IN ('ACCEPTED','ACTIVE')
             ORDER BY h.created_at DESC LIMIT 1`
          ).get() as { handshake_id: string } | undefined
          if (row?.handshake_id) filter.handshake_id = row.handshake_id
        } catch { /* ignore */ }
      }
      // When embedding unavailable: run structured lookup, then keyword fallback
      if (!embeddingService) {
        try {
          const { queryClassifier, structuredLookup, structuredLookupMulti, fetchBlocksForStructuredLookup } = await import('./structuredQuery')
          const trimmed = (query ?? '').trim()
          const classifierResult = queryClassifier(trimmed)
          const pathForFetch = classifierResult.fieldPaths?.[0] ?? classifierResult.fieldPath
          if (classifierResult.matched && pathForFetch) {
            const blocks = fetchBlocksForStructuredLookup(db, filter, pathForFetch)
            if (blocks.length > 0) {
              const structResult = classifierResult.fieldPaths && classifierResult.fieldPaths.length > 0
                ? structuredLookupMulti(blocks, classifierResult.fieldPaths)
                : structuredLookup(blocks, classifierResult.fieldPath!)
              if (structResult.found && structResult.value && structResult.source) {
                const matched_field_label = pathToHumanLabel(pathForFetch)
                const enriched = [{
                  block_id: structResult.source.block_id,
                  handshake_id: structResult.source.handshake_id,
                  source: structResult.source.source ?? 'sent',
                  snippet: structResult.value,
                  payload_ref: structResult.value,
                  score: 1,
                  type: 'profile',
                  matched_field_label,
                  structured_result: true,
                  governance_summary: 'No restrictions' as string,
                }]
                return {
                  success: true,
                  results: enriched,
                  degraded: 'structured_only',
                  contextRetrieval: { mode: 'none', ok: true },
                }
              }
            }
          }
          // Keyword/text fallback when no structured match
          const { keywordSearch } = await import('./keywordSearch')
          const keywordResults = keywordSearch(db, trimmed, filter, limit ?? 20)
          const { parseGovernanceJson, resolveEffectiveGovernance } = await import('./contextGovernance')
          const enriched = keywordResults.map((r) => {
            const row = db.prepare('SELECT governance_json FROM context_blocks WHERE handshake_id=? AND block_id=? AND block_hash=?').get(r.handshake_id, r.block_id, r.block_hash) as { governance_json?: string } | undefined
            const record = getHandshakeRecord(db, r.handshake_id)
            let governance: ContextItemGovernance | null = null
            if (record) {
              const itemGov = parseGovernanceJson(row?.governance_json)
              const legacy = {
                block_id: r.block_id,
                type: r.type,
                data_classification: r.data_classification,
                scope_id: r.scope_id,
                sender_wrdesk_user_id: r.sender_wrdesk_user_id,
                publisher_id: r.sender_wrdesk_user_id,
                source: r.source,
              }
              governance = resolveEffectiveGovernance(itemGov, legacy, record, record.relationship_id)
            }
            const policy = governance?.usage_policy
            let governance_summary: string
            if (!policy) {
              governance_summary = 'No restrictions'
            } else if (policy.local_ai_allowed === false) {
              governance_summary = 'No AI'
            } else if (policy.cloud_ai_allowed === true) {
              governance_summary = 'Cloud AI allowed'
            } else if (policy.local_ai_allowed === true) {
              governance_summary = 'Local AI only'
            } else {
              governance_summary = 'No restrictions'
            }
            const snippet = extractSnippetFromPayload(r.payload_ref ?? '')
            return { ...r, governance_summary, snippet: snippet || r.payload_ref }
          })
          return {
            success: true,
            results: enriched,
            degraded: 'keyword_fallback',
            contextRetrieval: {
              mode: keywordResults.length > 0 ? 'keyword' : 'none',
              ok: true,
              warningCode: 'embedding_service_unavailable',
            },
          }
        } catch (err: any) {
          console.error('[IPC] semanticSearch degraded fallback error:', err?.message)
          return { success: false, error: 'embedding_unavailable' }
        }
      }
      try {
        const results = await semanticSearch(db, query ?? '', filter, limit ?? 20, embeddingService)
        const { parseGovernanceJson, resolveEffectiveGovernance } = await import('./contextGovernance')
        const enriched = results.map((r) => {
          const row = db.prepare('SELECT governance_json FROM context_blocks WHERE handshake_id=? AND block_id=? AND block_hash=?').get(r.handshake_id, r.block_id, r.block_hash) as { governance_json?: string } | undefined
          const record = getHandshakeRecord(db, r.handshake_id)
          let governance: ContextItemGovernance | null = null
          if (record) {
            const itemGov = parseGovernanceJson(row?.governance_json)
            const legacy = {
              block_id: r.block_id,
              type: r.type,
              data_classification: r.data_classification,
              scope_id: r.scope_id,
              sender_wrdesk_user_id: r.sender_wrdesk_user_id,
              publisher_id: r.sender_wrdesk_user_id,
              source: r.source,
            }
            governance = resolveEffectiveGovernance(itemGov, legacy, record, record.relationship_id)
          }
          const policy = governance?.usage_policy
          let governance_summary: string
          if (!policy) {
            governance_summary = 'No restrictions'
          } else if (policy.local_ai_allowed === false) {
            governance_summary = 'No AI'
          } else if (policy.cloud_ai_allowed === true) {
            governance_summary = 'Cloud AI allowed'
          } else if (policy.local_ai_allowed === true) {
            governance_summary = 'Local AI only'
          } else {
            governance_summary = 'No restrictions'
          }
          return { ...r, governance_summary }
        })
        return { success: true, results: enriched, contextRetrieval: { mode: 'semantic', ok: true } }
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err)
        console.warn(SEMANTIC_SEARCH_LOG_TAG, detail)
        const trimmed = (query ?? '').trim()
        const { keywordSearch } = await import('./keywordSearch')
        const keywordResults = keywordSearch(db, trimmed, filter, limit ?? 20)
        const { parseGovernanceJson, resolveEffectiveGovernance } = await import('./contextGovernance')
        const enriched = keywordResults.map((r) => {
          const row = db.prepare('SELECT governance_json FROM context_blocks WHERE handshake_id=? AND block_id=? AND block_hash=?').get(r.handshake_id, r.block_id, r.block_hash) as { governance_json?: string } | undefined
          const record = getHandshakeRecord(db, r.handshake_id)
          let governance: ContextItemGovernance | null = null
          if (record) {
            const itemGov = parseGovernanceJson(row?.governance_json)
            const legacy = {
              block_id: r.block_id,
              type: r.type,
              data_classification: r.data_classification,
              scope_id: r.scope_id,
              sender_wrdesk_user_id: r.sender_wrdesk_user_id,
              publisher_id: r.sender_wrdesk_user_id,
              source: r.source,
            }
            governance = resolveEffectiveGovernance(itemGov, legacy, record, record.relationship_id)
          }
          const policy = governance?.usage_policy
          let governance_summary: string
          if (!policy) {
            governance_summary = 'No restrictions'
          } else if (policy.local_ai_allowed === false) {
            governance_summary = 'No AI'
          } else if (policy.cloud_ai_allowed === true) {
            governance_summary = 'Cloud AI allowed'
          } else if (policy.local_ai_allowed === true) {
            governance_summary = 'Local AI only'
          } else {
            governance_summary = 'No restrictions'
          }
          const snippet = extractSnippetFromPayload(r.payload_ref ?? '')
          return { ...r, governance_summary, snippet: snippet || r.payload_ref }
        })
        return {
          success: true,
          results: enriched,
          degraded: 'keyword_fallback',
          contextRetrieval: {
            mode: keywordResults.length > 0 ? 'keyword' : 'none',
            ok: true,
            warningCode: 'semantic_embed_failed',
          },
        }
      }
    }

    case 'beap.getDevicePublicKey': {
      try {
        const publicKey = await getDeviceX25519PublicKey()
        return { success: true, publicKey }
      } catch (e) {
        if (e instanceof DeviceKeyNotFoundError) {
          return { success: false, error: e.message, code: e.code }
        }
        console.error('[IPC] beap.getDevicePublicKey failed:', e)
        return { success: false, error: String(e) }
      }
    }

    case 'beap.getMlkemSecret': {
      // Returns the ML-KEM-768 secret key for a handshake from the Electron DB.
      // Used by importPipeline.ts (extension sandbox decrypt path) to perform hybrid
      // decapsulation. The secret never enters chrome.storage — it lives only in the
      // encrypted orchestrator DB (local_mlkem768_secret_key_b64).
      const hsId = typeof params.handshakeId === 'string' ? params.handshakeId.trim() : ''
      if (!hsId) return { success: false, error: 'handshakeId is required' }
      if (!db) return { success: false, error: 'Database unavailable' }
      try {
        const rec = getHandshakeRecord(db, hsId)
        const secret = rec?.local_mlkem768_secret_key_b64?.trim() ?? null
        if (!secret) {
          return { success: false, error: `No ML-KEM secret found for handshake: ${hsId}` }
        }
        return { success: true, mlkemSecretB64: secret }
      } catch (e) {
        console.error('[IPC] beap.getMlkemSecret failed:', e)
        return { success: false, error: String(e) }
      }
    }

    case 'beap.deriveSharedSecret': {
      const peerPublicKeyB64 = typeof params.peerPublicKeyB64 === 'string' ? params.peerPublicKeyB64.trim() : ''
      const handshakeId = typeof params.handshakeId === 'string' ? params.handshakeId.trim() : '(unknown)'
      if (!peerPublicKeyB64) {
        return { success: false, error: 'peerPublicKeyB64 is required' }
      }
      try {
        // For old handshakes (created before the device-key migration), the ephemeral private key
        // is stored in local_x25519_private_key_b64 on the handshake record. Use it when present
        // so that ECDH produces a shared secret consistent with what the receiver expects.
        // For new handshakes (local_x25519_private_key_b64 = NULL), fall through to the device key.
        let privateKeyB64: string | null = null
        if (db && handshakeId && handshakeId !== '(unknown)') {
          try {
            const hsRecord = getHandshakeRecord(db, handshakeId)
            if (hsRecord?.local_x25519_private_key_b64?.trim()) {
              privateKeyB64 = hsRecord.local_x25519_private_key_b64.trim()
              console.log(`[IPC] beap.deriveSharedSecret: using handshake-stored private key for ${handshakeId}`)
            }
          } catch {
            // DB lookup failed — fall through to device key
          }
        }
        if (!privateKeyB64) {
          const { privateKey } = await getDeviceX25519KeyPair()
          privateKeyB64 = privateKey
          console.log(`[IPC] beap.deriveSharedSecret: using device private key for ${handshakeId}`)
        }
        const privateKeyBytes = Buffer.from(privateKeyB64, 'base64')
        const peerPublicKeyBytes = Buffer.from(peerPublicKeyB64, 'base64')
        if (privateKeyBytes.length !== 32) {
          return { success: false, error: `Invalid private key length: ${privateKeyBytes.length}` }
        }
        if (peerPublicKeyBytes.length !== 32) {
          return { success: false, error: `Invalid peer public key length: ${peerPublicKeyBytes.length}` }
        }
        const sharedSecret = x25519.getSharedSecret(privateKeyBytes, peerPublicKeyBytes)
        console.log(`[IPC] beap.deriveSharedSecret: ECDH completed for handshake ${handshakeId}`)
        return {
          success: true,
          sharedSecretB64: Buffer.from(sharedSecret).toString('base64'),
        }
      } catch (e) {
        if (e instanceof DeviceKeyNotFoundError) {
          return { success: false, error: e.message, code: e.code }
        }
        console.error('[IPC] beap.deriveSharedSecret failed:', e)
        return { success: false, error: String(e) }
      }
    }

    // ── Phase 3 (3B): WRC publisher resolution ──────────────────────────────
    // Lives in main because MV3 has no DNS, and the dual-channel validation is
    // not something a renderer may be trusted to have performed. The extension
    // gets the client's typed result verbatim — including the distinct failure
    // reason — so no caller has to re-derive why a code did not resolve.
    case 'wrc.resolvePublisher': {
      const { handleWrcResolvePublisher } = await import('../wrc/wrcRuntime')
      return handleWrcResolvePublisher((params ?? {}) as Record<string, unknown>)
    }

    // WR Code grammar-v2 manual entry [XVI.5.8, XVI.5.9]: the capture gate
    // (all classes, prefix-aware, fail-closed) as a pure local call. No
    // network effect — submission is the separate `wrc.submitReference` below.
    case 'wrc.captureReference': {
      const { handleWrcCaptureReference } = await import('../wrc/wrcRuntime')
      return handleWrcCaptureReference((params ?? {}) as Record<string, unknown>)
    }

    // Explicit user-triggered scan of free text for WR Code candidates
    // [XVI.3, XVI.7.4a]: the only way a loose textual reference is detected.
    // Local, no network; candidates are submitted separately.
    case 'wrc.detectReferences': {
      const { handleWrcDetectReferences } = await import('../wrc/wrcRuntime')
      return handleWrcDetectReferences((params ?? {}) as Record<string, unknown>)
    }

    // WR Code submission [XVI.7.6]: THE resolution path. Runs the six ordered
    // fail-closed gates (syntax → namespace → entry → self-match →
    // relay-release → capsule-admission); first failure terminates with the
    // gate number and a precise reason. No other call resolves a reference.
    case 'wrc.submitReference': {
      const { handleWrcSubmitReference } = await import('../wrc/wrcRuntime')
      return handleWrcSubmitReference((params ?? {}) as Record<string, unknown>)
    }

    // WR Code explicit acceptance [XVI.8.4 consume_at = acceptance]: THE
    // consumption boundary. Accepts only a runtime-minted acceptance token
    // from a successful `wrc.submitReference` — no caller can name an entry
    // and mark it consumed. Single-shot; consumption is the durable CAS.
    case 'wrc.acceptReference': {
      const { handleWrcAcceptReference } = await import('../wrc/wrcRuntime')
      return handleWrcAcceptReference((params ?? {}) as Record<string, unknown>)
    }

    // "Find WR Codes in this message": main decides whether the message may be
    // scanned (verified seal + channel_pass) before anything is scanned.
    case 'wrc.scanMessage': {
      const { handleWrcScanMessage } = await import('../wrc/wrcMessageScan')
      return handleWrcScanMessage(db, (params ?? {}) as Record<string, unknown>)
    }

    // WR Code decline: spends the acceptance token and releases the §XVI.8.4
    // reservation at once, so a declined offer never consumes a use.
    case 'wrc.declineReference': {
      const { handleWrcDeclineReference } = await import('../wrc/wrcRuntime')
      return handleWrcDeclineReference((params ?? {}) as Record<string, unknown>)
    }

    // Build flavor and configuration, so a surface can mark test-registry
    // material as test data before rendering it.
    case 'wrc.runtimeStatus': {
      const { handleWrcRuntimeStatus } = await import('../wrc/wrcRuntime')
      return handleWrcRuntimeStatus()
    }

    // ── Phase B, PR B-8: Extension BEAP Inbox — sealed read + operational mutations ──
    // ── Phase B, PR B-8.1: cursor-based pagination helpers ──

    case 'handshake.beapInbox.list': {
      if (!db) return { success: false, error: 'Database unavailable' }
      const { cursor = null, limit = 200 } = (params ?? {}) as {
        cursor?: string | null
        limit?: number
      }
      const effectiveLimit = Math.min(typeof limit === 'number' && limit > 0 ? limit : 200, 1000)

      // Decode an opaque cursor produced by this handler.
      // Cursor encodes { t: received_at (ms epoch), i: message id } as base64url JSON.
      // The renderer treats cursors as opaque strings; they must not contain PII.
      const decodeCursor = (raw: string): { received_at: number; id: string } | null => {
        try {
          const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
          if (
            parsed !== null && typeof parsed === 'object' &&
            typeof (parsed as Record<string, unknown>).t === 'number' &&
            typeof (parsed as Record<string, unknown>).i === 'string'
          ) {
            return { received_at: (parsed as { t: number; i: string }).t, id: (parsed as { t: number; i: string }).i }
          }
          return null
        } catch { return null }
      }

      type InboxRow = {
        id: string; handshake_id: string | null; subject: string | null; body_text: string | null
        depackaged_json: string | null; depackaged_metadata: string | null; received_at: number; read_status: number; archived: number
        has_attachments: number; attachment_count: number; ai_analysis_json: string | null
        urgency_score: number | null; from_address: string | null; from_name: string | null
        source_type: string | null; seal: string | null; seal_input_json: string | null
        validated_at: string | null; validation_reason: string | null
      }

      const pos = cursor ? decodeCursor(cursor) : null

      // Stable sort: received_at DESC, id DESC (id is UUID — string comparison gives
      // a consistent tiebreaker when two messages share the same millisecond).
      const rows = pos
        ? sealedQuery<InboxRow>(
            db,
            `SELECT id, handshake_id, subject, body_text, depackaged_json, depackaged_metadata, received_at, read_status, archived,
                    has_attachments, attachment_count, ai_analysis_json, urgency_score, from_address, from_name,
                    source_type, seal, seal_input_json, seal_key_source,
                    validated_at, validation_reason
             FROM inbox_messages
             WHERE deleted = 0
               AND (received_at < ? OR (received_at = ? AND id < ?))
             ORDER BY received_at DESC, id DESC
             LIMIT ?`,
            [pos.received_at, pos.received_at, pos.id, effectiveLimit],
            'depackaged_json',
            { keySources: inboxRowKeySources },
          )
        : sealedQuery<InboxRow>(
            db,
            `SELECT id, handshake_id, subject, body_text, depackaged_json, depackaged_metadata, received_at, read_status, archived,
                    has_attachments, attachment_count, ai_analysis_json, urgency_score, from_address, from_name,
                    source_type, seal, seal_input_json, seal_key_source,
                    validated_at, validation_reason
             FROM inbox_messages
             WHERE deleted = 0
             ORDER BY received_at DESC, id DESC
             LIMIT ?`,
            [effectiveLimit],
            'depackaged_json',
            { keySources: inboxRowKeySources },
          )

      let attStmt: { all: (id: string) => Array<{ attachment_id: string; filename: string | null; mime_type: string | null; size_bytes: number | null; content_sha256: string | null }> } | null = null
      try {
        attStmt = db.prepare(
          `SELECT attachment_id, filename, mime_type, size_bytes, content_sha256 FROM inbox_attachments WHERE message_id = ?`,
        ) as typeof attStmt
      } catch { /* inbox_attachments absent — attachments array will be empty */ }

      const items = rows.map((row) => ({
        id: row.id,
        handshake_id: row.handshake_id,
        subject: row.subject,
        body_text: row.body_text,
        depackaged_json: row.depackaged_json,
        depackaged_metadata: row.depackaged_metadata,
        received_at: row.received_at,
        read_status: row.read_status,
        archived: row.archived,
        has_attachments: row.has_attachments,
        attachment_count: row.attachment_count,
        ai_analysis_json: row.ai_analysis_json,
        urgency_score: row.urgency_score,
        from_address: row.from_address,
        from_name: row.from_name,
        source_type: row.source_type,
        validated_at: row.validated_at,
        validation_reason: row.validation_reason,
        attachments: attStmt ? attStmt.all(row.id) : [],
      }))

      // nextCursor is non-null only when there may be more rows (received exactly effectiveLimit).
      const lastRow = items[items.length - 1]
      const nextCursor: string | null =
        lastRow && rows.length === effectiveLimit
          ? Buffer.from(JSON.stringify({ t: lastRow.received_at, i: lastRow.id })).toString('base64url')
          : null

      return { success: true, items, nextCursor }
    }

    // ── Phase B, PR B-8.2: getMany — gate-verified read for patch mode ──────────

    case 'handshake.beapInbox.getMany': {
      if (!db) return { success: false, error: 'Database unavailable' }
      const { rowIds } = (params ?? {}) as { rowIds?: unknown }
      if (!Array.isArray(rowIds) || rowIds.length === 0) return { success: true, rows: [] }
      // Clamp to 500 ids — prevents unbounded query construction.
      const ids = (rowIds as unknown[])
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .slice(0, 500)
      if (ids.length === 0) return { success: true, rows: [] }

      type InboxRow = {
        id: string; handshake_id: string | null; subject: string | null; body_text: string | null
        depackaged_json: string | null; depackaged_metadata: string | null; received_at: number; read_status: number; archived: number
        has_attachments: number; attachment_count: number; ai_analysis_json: string | null
        urgency_score: number | null; from_address: string | null; from_name: string | null
        source_type: string | null; seal: string | null; seal_input_json: string | null
        validated_at: string | null; validation_reason: string | null
      }

      const placeholders = ids.map(() => '?').join(', ')
      const rows = sealedQuery<InboxRow>(
        db,
        `SELECT id, handshake_id, subject, body_text, depackaged_json, depackaged_metadata, received_at, read_status, archived,
                has_attachments, attachment_count, ai_analysis_json, urgency_score, from_address, from_name,
                source_type, seal, seal_input_json, seal_key_source,
                validated_at, validation_reason
         FROM inbox_messages
         WHERE deleted = 0 AND id IN (${placeholders})`,
        ids,
        'depackaged_json',
        { keySources: inboxRowKeySources },
      )

      let attStmt: { all: (id: string) => Array<{ attachment_id: string; filename: string | null; mime_type: string | null; size_bytes: number | null; content_sha256: string | null }> } | null = null
      try {
        attStmt = db.prepare(
          `SELECT attachment_id, filename, mime_type, size_bytes, content_sha256 FROM inbox_attachments WHERE message_id = ?`,
        ) as typeof attStmt
      } catch { /* inbox_attachments absent */ }

      const result = rows.map((row) => ({
        id: row.id,
        handshake_id: row.handshake_id,
        subject: row.subject,
        body_text: row.body_text,
        depackaged_json: row.depackaged_json,
        depackaged_metadata: row.depackaged_metadata,
        received_at: row.received_at,
        read_status: row.read_status,
        archived: row.archived,
        has_attachments: row.has_attachments,
        attachment_count: row.attachment_count,
        ai_analysis_json: row.ai_analysis_json,
        urgency_score: row.urgency_score,
        from_address: row.from_address,
        from_name: row.from_name,
        source_type: row.source_type,
        validated_at: row.validated_at,
        validation_reason: row.validation_reason,
        attachments: attStmt ? attStmt.all(row.id) : [],
      }))
      return { success: true, rows: result }
    }

    // ── Mutation handlers — each now returns rowId for patch-mode refresh ──────

    case 'handshake.beapInbox.markRead': {
      if (!db) return { success: false, error: 'Database unavailable' }
      const { messageId, read } = (params ?? {}) as { messageId?: string; read?: boolean }
      if (!messageId) return { success: false, error: 'messageId is required' }
      prepareSealedOperationalUpdate(
        db, `UPDATE inbox_messages SET read_status = ? WHERE id = ?`
      ).run(read ? 1 : 0, messageId)
      return { success: true, rowId: messageId }
    }

    case 'handshake.beapInbox.archive': {
      if (!db) return { success: false, error: 'Database unavailable' }
      const { messageId } = (params ?? {}) as { messageId?: string }
      if (!messageId) return { success: false, error: 'messageId is required' }
      prepareSealedOperationalUpdate(
        db, `UPDATE inbox_messages SET archived = 1 WHERE id = ?`
      ).run(messageId)
      return { success: true, rowId: messageId }
    }

    case 'handshake.beapInbox.unarchive': {
      if (!db) return { success: false, error: 'Database unavailable' }
      const { messageId } = (params ?? {}) as { messageId?: string }
      if (!messageId) return { success: false, error: 'messageId is required' }
      prepareSealedOperationalUpdate(
        db, `UPDATE inbox_messages SET archived = 0 WHERE id = ?`
      ).run(messageId)
      return { success: true, rowId: messageId }
    }

    case 'handshake.beapInbox.classify': {
      if (!db) return { success: false, error: 'Database unavailable' }
      const { messageId, aiAnalysis, urgencyScore } = (params ?? {}) as {
        messageId?: string
        aiAnalysis?: Record<string, unknown> | null
        urgencyScore?: number | null
      }
      if (!messageId) return { success: false, error: 'messageId is required' }
      const resealResult = await resealWithAiAnalysis(db, messageId, aiAnalysis ?? null)
      if (!resealResult.ok) return { success: false, error: resealResult.error }
      if (typeof urgencyScore === 'number') {
        prepareSealedOperationalUpdate(
          db, `UPDATE inbox_messages SET urgency_score = ? WHERE id = ?`
        ).run(urgencyScore, messageId)
      }
      return { success: true, rowId: messageId }
    }

    case 'handshake.beapInbox.setUrgency': {
      if (!db) return { success: false, error: 'Database unavailable' }
      const { messageId, urgencyScore } = (params ?? {}) as { messageId?: string; urgencyScore?: number }
      if (!messageId) return { success: false, error: 'messageId is required' }
      if (typeof urgencyScore !== 'number') return { success: false, error: 'urgencyScore must be a number' }
      prepareSealedOperationalUpdate(
        db, `UPDATE inbox_messages SET urgency_score = ? WHERE id = ?`
      ).run(urgencyScore, messageId)
      return { success: true, rowId: messageId }
    }

    default:
      return { error: 'unknown_method', reason: ReasonCode.INTERNAL_ERROR }
  }
}
export function registerHandshakeRoutes(app: any, getDb: () => any): void {
  app.get('/api/handshake/status/:id', (req: any, res: any) => {
    try {
      const db = getDb()
      if (!db) return res.status(503).json({ error: 'vault_locked' })
      const record = toHandshakeView(getHandshakeRecord(db, req.params.id))
      res.json({ record, reason: record ? 'OK' : 'HANDSHAKE_NOT_FOUND' })
    } catch (err: any) {
      res.status(500).json({ error: err?.message })
    }
  })

  app.get('/api/handshake/list', (req: any, res: any) => {
    try {
      const db = getDb()
      if (!db) return res.status(503).json({ error: 'vault_locked' })
      const state = req.query.state as HandshakeState | undefined
      const relationship_id = req.query.relationship_id as string | undefined
      const records = toHandshakeViews(listHandshakeRecords(db, { state, relationship_id }))
      res.json({ records })
    } catch (err: any) {
      res.status(500).json({ error: err?.message })
    }
  })

  app.get('/api/handshake/:id/context-blocks', (req: any, res: any) => {
    try {
      const db = getDb()
      if (!db) return res.status(503).json({ error: 'vault_locked' })
      const purpose = req.query.purpose as string | undefined
      let blocks = queryContextBlocksWithGovernance(db, req.params.id)
      const record = getHandshakeRecord(db, req.params.id)
      const baseline = record ? baselineFromHandshake(record) : null
      if (purpose === 'local_ai') blocks = filterBlocksForLocalAI(blocks, baseline)
      else if (purpose === 'cloud_ai') blocks = filterBlocksForCloudAI(blocks, baseline)
      else if (purpose === 'export') blocks = filterBlocksForExport(blocks, baseline)
      else if (purpose === 'search') blocks = filterBlocksForSearch(blocks, baseline)
      else if (purpose === 'peer_transmission') blocks = filterBlocksForPeerTransmission(blocks, baseline)
      else if (purpose === 'auto_reply') blocks = filterBlocksForAutoReply(blocks, baseline)
      res.json({ blocks })
    } catch (err: any) {
      res.status(500).json({ error: err?.message })
    }
  })

  app.post('/api/handshake/:id/revoke', async (req: any, res: any) => {
    try {
      const db = getDb()
      if (!db) return res.status(503).json({ error: 'vault_locked' })
      const session = _getSession()
      const peer = session ? sendRevokeToPeer(db, session, req.params.id) : { sent: false }
      await revokeHandshake(db, req.params.id, 'local-user', session?.wrdesk_user_id)
      res.json({ success: true, peer_notified: peer.sent })
    } catch (err: any) {
      res.status(500).json({ error: err?.message })
    }
  })
}

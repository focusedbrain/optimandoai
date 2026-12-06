/**
 * BeapPackageBuilder Service
 * 
 * Builds BEAP packages with correct encoding and identity semantics:
 * - qBEAP (Private): Handshake-derived, encrypted, receiver-bound
 * - pBEAP (Public): No encryption, auditable, no receiver binding
 * 
 * @version 1.0.0
 */

import type { RecipientMode, SelectedRecipient } from '../components/RecipientModeSwitch'
import type { SelectedHandshakeRecipient } from '../../handshake/rpcTypes'
import type { DeliveryMethod } from '../components/DeliveryMethodPanel'
import type { BeapBuildResult } from '../../beap-builder/types'
import type { CapsuleAttachment, SessionImportArtefact, QuarantineCloneTransportMetadata } from '../../beap-builder/canonical-types'
import type { AiProvenance } from '@shared/aiProvenance'
import { stripAgentBoxesFromGrids } from './stripAgentBoxesFromGrids'
import { assertNoSemanticContentInTransport } from '../../beap-builder/parserService'
import type {
  OutboundRequestDebugSnapshot,
  ClientSendFailureDebug,
  SendBeapViaP2PResult,
} from '../../handshake/handshakeRpc'
import {
  buildDefaultProcessingOffer,
  mergeWithNoneDefaults,
  validateProcessingEventOffer,
  validateOfferSet,
  isProcessingPermitted,
  type ProcessingEventOffer,
  type ProcessingEventDeclaration,
  type ProcessingProvider,
  type ConsentSelectableOfferSet,
  type ConsentSelectableOffer,
} from './processingEvents'
// Packages are built, sealed and signed in desktop main (beap.composeAndSend); only types and the
// PQ availability stubs remain from the legacy crypto modules.
import { pqKemSupported, pqKemSupportedAsync, type BeapSignature, type CapsulePayloadEnc } from './beapCrypto'
import {
  type OuterEnvelopeHeader,
  type InnerEnvelopeMetadata,
  type ArtefactTopology,
  type ArtefactTopologyEntry,
  buildArtefactTopology,
} from './outerEnvelope'
import type { PoAERecord } from './poae'
import { normalizeUrls, type ExtractedUrl } from './urlNormalizer'

// Re-export processing event types for consumers of this module
export type {
  ProcessingEventOffer,
  ProcessingEventDeclaration,
  ProcessingProvider,
  ConsentSelectableOffer,
  ConsentSelectableOfferSet,
  ProcessingEventClass,
  ProcessingBoundary,
  ProcessingScope,
  ProcessingRetention
} from './processingEvents'
export {
  buildDefaultProcessingOffer,
  buildLocalSemanticOffer,
  buildRemoteSemanticOffer,
  mergeWithNoneDefaults,
  validateProcessingEventOffer,
  validateOfferSet,
  coerceDeclarationToNoneIfUnboundable,
  getDeclarationForClass,
  isProcessingPermitted,
  getProviderIdsForClass,
  getRetentionForClass
} from './processingEvents'

// Re-export outer/inner envelope types for consumers of this module
export type {
  OuterEnvelopeHeader,
  InnerEnvelopeMetadata,
  ArtefactTopology,
  ArtefactTopologyEntry,
} from './outerEnvelope'
export { buildArtefactTopology } from './outerEnvelope'



/**
 * Error thrown when a BEAP operation would violate canon requirements.
 * This is a typed error for clear error handling in the UI.
 */
export class BeapCanonViolationError extends Error {
  readonly canonRules: string[]
  readonly requirement: string
  
  constructor(message: string, canonRules: string[], requirement: string) {
    super(message)
    this.name = 'BeapCanonViolationError'
    this.canonRules = canonRules
    this.requirement = requirement
  }
}

// =============================================================================
// Debug Validation Flag Detection
// =============================================================================

/**
 * Check if BEAP debug validation is enabled.
 * 
 * Supports both Node-style (process.env) and Vite-style (import.meta.env) environments.
 * This allows validation to work in extension builds where process.env may be absent.
 * 
 * @returns true if BEAP_DEBUG_VALIDATE === '1'
 */
function isBeapDebugValidateEnabled(): boolean {
  // Check Node-style env (process.env)
  try {
    if (typeof process !== 'undefined' && process.env?.BEAP_DEBUG_VALIDATE === '1') {
      return true
    }
  } catch {
    // process may throw in some environments
  }
  
  // Check Vite-style env (import.meta.env)
  try {
    // Use indirect access to avoid build-time errors when import.meta is unavailable
    const meta = (typeof globalThis !== 'undefined' && (globalThis as Record<string, unknown>).__vite_import_meta__) as { env?: Record<string, string> } | undefined
    if (meta?.env?.BEAP_DEBUG_VALIDATE === '1') {
      return true
    }
    // Direct check for Vite environment
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (typeof (import.meta as any)?.env?.BEAP_DEBUG_VALIDATE === 'string' && 
        (import.meta as any).env.BEAP_DEBUG_VALIDATE === '1') {
      return true
    }
  } catch {
    // import.meta may not exist in all environments
  }
  
  return false
}

// =============================================================================
// Post-Quantum Cryptography Availability
// =============================================================================

/**
 * Check if post-quantum cryptography (ML-KEM-768) is available (sync, cached).
 * 
 * Per canon A.3.054.10: "uses post-quantum encryption as the default for qBEAP"
 * Per canon A.3.13: ".qBEAP MUST be encrypted using post-quantum-ready end-to-end cryptography"
 * 
 * Delegates to pqKemSupported() in beapCrypto module.
 * Note: This uses cached value. For authoritative check, use isPostQuantumAvailableAsync().
 * 
 * Exported for testing and runtime inspection.
 * 
 * @returns true if PQ crypto is available (cached), false otherwise
 */
export function isPostQuantumAvailable(): boolean {
  return pqKemSupported()
}

/**
 * Check if post-quantum cryptography is available (async, authoritative).
 * 
 * This queries the Electron backend for actual PQ library availability.
 * 
 * @returns true if PQ crypto is available
 */
export async function isPostQuantumAvailableAsync(): Promise<boolean> {
  return pqKemSupportedAsync()
}

/**
 * PQ metadata structure for header.crypto.pq
 * Exported for type-safe access in tests and package inspection.
 */
export interface PQMetadata {
  /** Whether PQ is required by policy */
  required: boolean
  /** Whether PQ is active in this package */
  active: boolean
  /** KEM algorithm identifier */
  kem?: 'ML-KEM-768'
  /** Whether hybrid mode (PQ + classical) is used */
  hybrid?: boolean
  /** 
   * Base64-encoded KEM ciphertext for recipient decapsulation.
   * Present when active=true. Required for recipient to recover shared secret.
   */
  kemCiphertextB64?: string
}

/**
 * Size limits for BEAP packages (per canon A.3.054.9).
 * 
 * These limits are declared in the header and AAD-bound for integrity.
 * The builder enforces these limits and fails closed on overflow.
 */
export interface SizeLimits {
  /** Maximum envelope size in bytes (outer control layer) */
  envelopeMaxBytes: number
  /** Maximum capsule plaintext size in bytes */
  capsulePlaintextMaxBytes: number
  /** Maximum single artefact size in bytes */
  artefactMaxBytes: number
  /** Maximum total package size in bytes */
  packageMaxBytes: number
  /** Maximum chunk size in bytes (for chunked encryption) */
  chunkMaxBytes: number
  /** Computed: actual capsule plaintext size */
  capsulePlaintextBytes?: number
  /** Computed: total artefacts plaintext size */
  artefactsTotalBytes?: number
}

/**
 * Build compliance notes based on PQ status.
 * 
 * Per canon:
 * - A.3.054.10: "uses post-quantum encryption as the default for qBEAP"
 * - A.3.13: ".qBEAP MUST be encrypted using post-quantum-ready end-to-end cryptography"
 * 
 * Note: For qBEAP, this function is only called when PQ is active (since we fail closed otherwise).
 * 
 * @param pq - PQ metadata
 * @returns Array of compliance notes
 */
function buildComplianceNotes(pq: PQMetadata): string[] {
  const notes: string[] = []
  
  // PQ hybrid key agreement (per canon A.3.054.10 / A.3.13)
  if (pq.active && pq.hybrid) {
    notes.push('ML-KEM-768 + X25519 hybrid key agreement (post-quantum secure per canon A.3.054.10)')
  }
  
  // Chunking (per canon A.3.054.11)
  notes.push('Chunking implemented (per canon A.3.054.11): artefacts >1MB use per-chunk encryption')
  
  // Canon source reference
  notes.push('Canon source: external (referenced by A.3.* section IDs)')
  
  return notes
}

// =============================================================================
// Types
// =============================================================================

/**
 * Policy signals for draft builds.
 * These are derived from the sender's policy configuration.
 */
export interface DraftBuildPolicy {
  /**
   * If true, qBEAP builds MUST have encryptedMessage content.
   * Default: false (encrypted message is optional)
   */
  requiresEncryptedMessage?: boolean
  
  /**
   * If true, automation tags (#...) in plaintext are forbidden when
   * encryptedMessage exists. Tags must be in encrypted content only.
   * Default: false (tags allowed in both)
   */
  requiresPrivateTriggersInEncryptedOnly?: boolean
}

export interface BeapPackageConfig {
  recipientMode: RecipientMode
  deliveryMethod: DeliveryMethod
  selectedRecipient: SelectedRecipient | null
  senderFingerprint: string
  senderFingerprintShort: string
  /**
   * Correlation id generated in the UI at send_clicked time.
   * Propagated through IPC to the main-process handler for `[BEAP_MSG_*]` log correlation.
   */
  _beapMsgId?: string
  /**
   * Set to true by executeDeliveryAction when checkHandshakeSendReady confirms the handshake
   * has local_x25519_private_key_b64 stored (old-flow / pre-migration handshake).
   * When true, BeapPackageBuilder skips the device-key-vs-handshake-key invariant check and
   * uses the stored ephemeral public key as the header sender key so the receiver can decrypt.
   */
  handshakeHasStoredPrivateKey?: boolean
  emailTo?: string
  subject?: string
  messageBody: string
  /**
   * Attachments with full CapsuleAttachment data including
   * semanticContent and rasterProof from parser/rasterizer.
   */
  attachments?: CapsuleAttachment[]
  /**
   * Raster artefacts (base64 page images) from PDF rasterization.
   * Kept separate from CapsuleAttachment to avoid bloating the manifest.
   */
  rasterArtefacts?: Array<{
    artefactRef: string
    attachmentId: string
    page: number
    mime: string
    base64: string
    sha256: string
    width: number
    height: number
    bytes: number
  }>
  /**
   * Original file bytes for archival (ONLY for download builder).
   * These are encrypted and stored as "original" class artefacts per canon A.3.043.
   * Kept separate from CapsuleAttachment to avoid polluting canonical types.
   */
  originalFiles?: Array<{
    attachmentId: string
    filename: string
    mime: string
    base64: string
  }>
  /**
   * Encrypted message content for qBEAP (private) mode only.
   * This is the authoritative capsule-bound content.
   * Never transported outside the BEAP package.
   */
  encryptedMessage?: string
  /**
   * Non-secret inbox routing semantics. Used by desktop inbox rows before qBEAP
   * depackaging completes, so UI/send routing does not infer reply mode from
   * transport-only fields like direct_beap or handshake_id.
   */
  inboxResponsePathMetadata?: {
    sandbox_clone?: boolean
    original_source_type?: 'email_plain' | 'email_beap' | 'direct_beap' | string
    original_response_path?: 'email' | 'native_beap'
    reply_transport?: 'email' | 'native_beap'
    /**
     * PR 5.2 / Decision B: clone provenance as a structured object.
     * Replaces the old body-appended `inbox_sandbox_clone_provenance` JSON block.
     * Contains `sandbox_clone`, `automation_sandbox_clone`, and `beap_sandbox_clone` sub-fields
     * so sandbox-side clone detection walkers still find the expected keys.
     */
    sandbox_clone_provenance?: Record<string, unknown>
    /**
     * Phase B, PR B-3 (Amendment 2, Decision B): quarantine clone transport marker
     * and associated metadata. See `QuarantineCloneTransportMetadata` in
     * `canonical-types.ts` for the full interface contract and security notes.
     *
     * When present with value `true`, the `encryptedMessage` field carries an opaque
     * quarantine blob rather than a regular qBEAP payload.
     */
    sandbox_clone_quarantine?: QuarantineCloneTransportMetadata['sandbox_clone_quarantine']
    transport_sender?: QuarantineCloneTransportMetadata['transport_sender']
    transport_received_at?: QuarantineCloneTransportMetadata['transport_received_at']
    blob_size_bytes?: QuarantineCloneTransportMetadata['blob_size_bytes']
    rejection_reason?: QuarantineCloneTransportMetadata['rejection_reason']
  }
  /**
   * Policy signals for build validation.
   * If not provided, conservative defaults are used.
   */
  policy?: DraftBuildPolicy
  /**
   * @deprecated IGNORED - PQ is now MANDATORY for qBEAP per canon.
   *
   * Per canon A.3.054.10: "uses post-quantum encryption as the default for qBEAP"
   * Per canon A.3.13: ".qBEAP MUST be encrypted using post-quantum-ready end-to-end cryptography"
   *
   * This option is retained for backward compatibility but has no effect.
   * qBEAP creation will ALWAYS fail closed if PQ is not available.
   * There is no opt-out from PQ for qBEAP.
   */
  requirePostQuantumForQbeap?: boolean

  /**
   * Processing Event declarations for this package (per canon A.3.054.9.1 + A.3.054.10.1 + A.3.054.14.1).
   *
   * Declares the sender's intent regarding how Capsule-bound content may
   * be processed by the receiver (AI inference, summarisation, automation).
   *
   * PROVIDER BINDING (A.3.054.10.1): When boundary is LOCAL or REMOTE, each
   * declaration MUST include at least one entry in providers[]. If providers
   * cannot be listed deterministically, the builder coerces boundary to NONE
   * via coerceDeclarationToNoneIfUnboundable() — fail-closed, not an error.
   *
   * OFFER SET (A.3.054.14.1): A full ProcessingEventOffer may include an
   * offerSet — a finite list of consent-selectable options the receiver may
   * present during approval. Offer set presence MUST NOT trigger processing.
   * Each option's declaration is individually validated. At most one entry
   * may have isDefault: true (requested preference only, not consent).
   *
   * Usage:
   *   - Omit entirely → buildDefaultProcessingOffer() is used (all-NONE).
   *   - Provide ProcessingEventDeclaration[] → mergeWithNoneDefaults() fills
   *     gaps and applies provider coercion for each entry.
   *   - Provide a full ProcessingEventOffer → validated as-is; invalid
   *     declarations or offer set violations cause { success: false } (fail-closed).
   *
   * Per A.3.054.14.1: absence of a class = NONE for that class. When an offer
   * set is present, the effective default compiles to NONE unless an explicit
   * isDefault: true entry exists (and even then, that default is a requested
   * preference that MUST be confirmed by explicit receiver-side consent).
   */
  processingEvents?: ProcessingEventDeclaration[] | ProcessingEventOffer
  /**
   * Session import artefact per Canon A.3.054.8.
   *
   * When present, exactly one artefact is serialized at the top-level
   * `session_import_artefact` key inside the capsule plaintext (qBEAP) or
   * pBEAP payload, alongside `subject`, `body`, and `attachments`.
   *
   * The Builder strips runtime `agentBoxes[]` from display grid entries
   * before serialization (see `stripAgentBoxesFromGrids`).
   *
   * The Builder does NOT run structural validation here — the Validator
   * is the sole authority on conformance (Annex I.3.3). A malformed
   * artefact will be rejected by the receiver's validate pass.
   *
   * per Canon A.3.054.8, A.3.054.7, A.3.054.10
   */
  sessionImportArtefact?: SessionImportArtefact

  /**
   * Art. 50 Layer A AI provenance for the message body.
   * When present, embedded as `content_provenance` in the capsule payload (qBEAP)
   * or public payload (pBEAP). Receivers that understand the field can surface
   * machine-readable marking; receivers that do not understand it skip it silently.
   */
  contentProvenance?: AiProvenance
}

export interface BeapEnvelopeHeader {
  /**
   * Envelope format version.
   * '1.0' = legacy flat single-header format (v1.0 packages).
   * '2.0' = dual-envelope format (v2.0 packages, inner envelope separate).
   */
  version: '1.0' | '2.0'
  encoding: 'qBEAP' | 'pBEAP'
  encryption_mode: 'AES-256-GCM' | 'NONE'
  timestamp: number
  sender_fingerprint: string
  receiver_fingerprint?: string
  receiver_binding?: {
    handshake_id: string
    display_name: string
    organization?: string
  }

  /**
   * Opaque recipient eligibility material (qBEAP v2.0 only).
   *
   * Per A.3.054.3 + A.3.055 Stage 0 (Normative):
   *   HMAC-SHA256(handshakeSharedSecret, "BEAP v2 eligibility" || sender_fp || receiver_fp || content_hash)
   *   Base64-encoded 32-byte opaque token. See `eligibilityCheck.ts` for derivation details.
   *
   * Absent on v1.0 packages (legacy eligibility via handshake_id string match).
   * Present on all v2.0 qBEAP packages.
   */
  receiver_eligibility?: string
  template_hash: string
  policy_hash: string
  content_hash: string
  /** Cryptographic metadata for qBEAP (encrypted) packages */
  crypto?: {
    /** 
     * Cryptographic suite identifier for forward compatibility.
     * Per canon A.3.054.10: qBEAP uses post-quantum encryption as default.
     * 
     * HYBRID_MLKEM768_X25519_AES256GCM_HKDFSHA256_ED25519_v1: Post-quantum hybrid (current)
     * BEAP-v1-X25519-AES256GCM-HKDF-Ed25519: Classical only (deprecated for qBEAP)
     */
    suiteId: 'HYBRID_MLKEM768_X25519_AES256GCM_HKDFSHA256_ED25519_v1' | 'BEAP-v1-X25519-AES256GCM-HKDF-Ed25519'
    aead: 'AES-256-GCM'
    kdf: 'HKDF-SHA256'
    hash: 'SHA-256'
    /** 
     * Key derivation method indicator.
     * HYBRID_MLKEM768_X25519: Post-quantum hybrid key agreement (current for qBEAP)
     * X25519_ECDH: Classical ECDH only (deprecated for qBEAP)
     */
    keyDerivation: 'HYBRID_MLKEM768_X25519' | 'X25519_ECDH'
    /** Base64-encoded envelope salt (16 bytes) */
    salt: string
    /** Handshake ID for key binding */
    handshake_id: string
    /** 
     * Sender's X25519 public key (base64, 32 bytes).
     * Required for receiver to perform ECDH key agreement.
     * Per canon A.3.054.10: key material must be included for decryption.
     */
    senderX25519PublicKeyB64: string
    /** 
     * Post-quantum cryptography metadata.
     * Contains KEM algorithm, ciphertext for decapsulation, and status flags.
     * When false, PQ is not active (deprecated for qBEAP).
     */
    pq: PQMetadata | false
  }
  /** Signing metadata */
  signing?: {
    algorithm: 'Ed25519'
    /** Key ID of the signing key */
    keyId: string
    /** Base64-encoded public key for verification */
    publicKey: string
  }
  /** 
   * Compliance metadata for canon alignment transparency.
   * Explicitly documents what is/isn't implemented.
   */
  compliance?: {
    /** Compliance level: FULL, PARTIAL, NONE */
    canon: 'FULL' | 'PARTIAL' | 'NONE'
    /** Notes about what's not implemented */
    notes: string[]
  }
  /**
   * Size limits for the package (per canon A.3.054.9).
   * Declared and enforced by builder, AAD-bound for integrity.
   */
  sizeLimits?: SizeLimits

  /**
   * Processing Event declarations.
   *
   * v1.0 packages (legacy): present here (flat outer header).
   * v2.0 packages (qBEAP): ABSENT here — moved to InnerEnvelopeMetadata.
   * v2.0 packages (pBEAP): present here (public-auditable mode, no inner envelope).
   *
   * Per A.3.054.9.1 + A.3.054.10.1 + A.3.054.14.1 (Normative):
   * SENDER-REQUESTED INTENT ONLY. SHALL NOT override receiver-side policy.
   */
  processingEvents?: ProcessingEventOffer
}

/**
 * Type alias for backward compatibility.
 * `OuterEnvelopeHeader` from `outerEnvelope.ts` is the canonical type for v2.0.
 * `BeapEnvelopeHeader` covers both v1.0 and v2.0 on the package wire format.
 */
export type { OuterEnvelopeHeader }

/**
 * Plaintext artefact entry (for pBEAP packages)
 */
export interface BeapArtefact {
  artefactRef: string
  attachmentId: string
  page: number
  mime: string
  base64: string
  sha256: string
  width: number
  height: number
  bytes: number
}

/**
 * Encrypted artefact entry (for qBEAP packages)
 */
export interface BeapArtefactEncrypted {
  /** Artefact class: "raster" for reconstructed page images, "original" for source files */
  class: 'raster' | 'original'
  artefactRef: string
  attachmentId: string
  /** Page number (for raster artefacts only) */
  page?: number
  /** Original filename (for original artefacts only) */
  filename?: string
  mime: string
  /** Base64-encoded nonce (legacy single-blob; absent for chunked artefacts) */
  nonce?: string
  /** Base64-encoded ciphertext (legacy single-blob; absent for chunked artefacts) */
  ciphertext?: string
  /** SHA-256 of plaintext (for verification after decrypt) */
  sha256Plain: string
  /** SHA-256 of ciphertext (for integrity verification) */
  sha256Cipher?: string
  /** Dimensions (for raster artefacts only) */
  width?: number
  height?: number
  /** Size of plaintext bytes */
  bytesPlain: number
}

export interface BeapPackage {
  header: BeapEnvelopeHeader
  /**
   * Outer envelope version.
   *
   * '1.0' = legacy flat single-header format. `header` contains all fields.
   *         `innerEnvelopeCiphertext` is absent. processingEvents is on `header`.
   * '2.0' = dual-envelope format (A.3.055 Stage 4).
   *         `innerEnvelopeCiphertext` is present for qBEAP packages.
   *         processingEvents is inside the inner envelope (qBEAP) or on `header` (pBEAP).
   *
   * Absent (undefined) = legacy v1.0 for backward compat with pre-versioned packages.
   */
  outerEnvelopeVersion?: '1.0' | '2.0'

  /**
   * Encrypted inner envelope blob (v2.0 qBEAP packages only).
   *
   * Wire format: `<nonce_b64>.<ciphertext_b64>` (AES-256-GCM).
   * AAD = canonical serialization of outer header fields.
   * Key = innerEnvelopeKey derived from HKDF('BEAP v2 inner-envelope').
   *
   * Present only when `outerEnvelopeVersion === '2.0'` AND `header.encoding === 'qBEAP'`.
   * Absent for pBEAP (no inner envelope — public-auditable mode).
   * Absent for v1.0 packages.
   */
  innerEnvelopeCiphertext?: string

  /** 
   * For pBEAP: Base64-encoded plaintext JSON
   * For qBEAP: NOT used (see payloadEnc)
   */
  payload?: string
  /**
   * Encrypted payload for qBEAP packages.
   * 
   * Per canon A.3.042: "The Capsule MUST be chunked."
   * New packages use chunked mode (chunking.enabled=true, chunks[]).
   * Legacy packages may use single-blob mode (nonce, ciphertext) for backward compat.
   */
  payloadEnc?: CapsulePayloadEnc
  /** 
   * Ed25519 signature over canonical signing data
   */
  signature: BeapSignature
  metadata: {
    created_at: number
    delivery_method: DeliveryMethod
    delivery_hint?: string // Email address for delivery (not identity)
    filename: string
    inbox_response_path?: BeapPackageConfig['inboxResponsePathMetadata']
  }
  /**
   * Plaintext artefacts (pBEAP only)
   */
  artefacts?: BeapArtefact[]
  /**
   * Encrypted artefacts (qBEAP only)
   */
  artefactsEnc?: BeapArtefactEncrypted[]
  /**
   * Sender-side Proof of Authenticated Execution record (A.3.054.12 — Normative).
   *
   * Generated ONLY after the capsule is fully finalized (encrypted, signed, inner envelope
   * committed). Binds to the finalized capsule state. No modification permitted after
   * PoAE binding. When `poae.anchorRequired === true`, receivers MUST verify the
   * anchor at Stage 2 before any capsule access.
   */
  poae?: PoAERecord
}

export interface PackageBuildResult {
  success: boolean
  package?: BeapPackage
  packageJson?: string
  error?: string
  /** Protocol error code when the build was aborted due to a deterministic invariant violation. */
  code?: string
}

export interface DeliveryResult {
  success: boolean
  action: 'sent' | 'copied' | 'downloaded' | 'preflight'
  message: string
  /**
   * When false while success is true, the outbound path did not confirm delivery (e.g. relay rejected).
   * When undefined (non-P2P or legacy RPC), treat as success together with `success`.
   */
  delivered?: boolean
  /** P2P queue / transport outcome from Electron when present (e.g. `BACKOFF_WAIT`) */
  code?: string
  /** P2P: set when delivery failed but the capsule may still be retried from the outbound queue */
  queued?: boolean
  /**
   * P2P: when the Electron queue is in backoff (`BACKOFF_WAIT`), absolute time (ms) after which
   * another send may reach the server. UI can disable Send until `Date.now() >= this`.
   */
  p2pCooldownUntilMs?: number
  /** Sanitized outbound HTTP diagnostics when Electron captured them (e.g. terminal HTTP 400). */
  p2pOutboundDebug?: OutboundRequestDebugSnapshot
  /** When relay rejects capsule_type; from Electron queue (no secrets). */
  derivedOutgoingRelayCapsuleType?: string | null
  /** Coordination P2P: 200 live push vs 202 queued offline (from `handshake.sendBeapViaP2P`). */
  coordinationRelayDelivery?: 'pushed_live' | 'queued_recipient_offline'
  /** True when Electron reports recipient-side ingest (optional; delivery receipts). */
  recipientIngestConfirmed?: boolean
  /** P2P: relay accepted but recipient ingest not yet confirmed (informational). */
  p2pRelayAcceptedPendingIngest?: boolean
  /** Build / preflight / client-side exception — DEBUG button (no transport round-trip). */
  clientSendFailureDebug?: ClientSendFailureDebug
  /** Present when relay rejected with sandbox_entitlement_required — URL to open for upgrade. */
  upgradeUrl?: string
  details?: {
    to?: string
    filename?: string
    clipboardContent?: string
  }
}

// =============================================================================
// Validation
// =============================================================================

export interface ValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
}

export function validatePackageConfig(config: BeapPackageConfig): ValidationResult {
  const errors: string[] = []
  const warnings: string[] = []

  // Recipient mode must be selected
  if (!config.recipientMode) {
    errors.push('Recipient mode must be selected (PRIVATE or PUBLIC)')
  }

  // PRIVATE mode requires handshake selection
  if (config.recipientMode === 'private' && !config.selectedRecipient) {
    errors.push('PRIVATE mode requires a verified handshake recipient')
  }

  // Sender fingerprint required
  if (!config.senderFingerprint) {
    errors.push('Sender fingerprint is required')
  }

  // Message body validation
  if (!config.messageBody?.trim()) {
    warnings.push('Message body is empty')
  }

  // Email delivery hints
  if (config.deliveryMethod === 'email') {
    if (config.recipientMode === 'private') {
      if (!config.selectedRecipient?.receiver_email_list?.length) {
        warnings.push('Selected handshake has no email address - manual delivery required')
      }
    } else if (config.recipientMode === 'public') {
      if (!config.emailTo?.trim()) {
        warnings.push('No delivery email specified for public distribution')
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings
  }
}

export function canBuildPackage(config: BeapPackageConfig): boolean {
  const validation = validatePackageConfig(config)
  return validation.valid
}

// =============================================================================
// Processing Event Resolution (A.3.054.9.1)
// =============================================================================

/**
 * Resolve the ProcessingEventOffer from config input.
 *
 * Accepts three forms from config.processingEvents:
 *   1. undefined / null        → canonical all-NONE default (A.3.054.14.1)
 *   2. ProcessingEventDeclaration[] → merged with NONE defaults for missing classes
 *   3. ProcessingEventOffer         → used as-is after validation
 *
 * Returns { offer } on success or { error } on validation failure (fail-closed).
 */
function resolveProcessingEventOffer(
  input: BeapPackageConfig['processingEvents']
): { offer: ProcessingEventOffer } | { error: string } {
  // Case 1: omitted → canonical default
  if (input === undefined || input === null) {
    return { offer: buildDefaultProcessingOffer() }
  }

  // Case 2: array of declarations → merge with NONE defaults
  if (Array.isArray(input)) {
    const offer = mergeWithNoneDefaults(input)
    const errors = validateProcessingEventOffer(offer)
    if (errors.length > 0) {
      const messages = errors.map(e => `[${e.code}] ${e.message}`).join('; ')
      return {
        error: `POLICY: processingEvents validation failed: ${messages}`
      }
    }
    return { offer }
  }

  // Case 3: full ProcessingEventOffer → validate declarations and offer set
  const offer = input as ProcessingEventOffer
  const errors = validateProcessingEventOffer(offer)
  if (errors.length > 0) {
    const messages = errors.map(e => `[${e.code}] ${e.message}`).join('; ')
    return {
      error: `POLICY: processingEvents validation failed: ${messages}`
    }
  }

  // Validate offer set when present (A.3.054.14.1)
  if (offer.offerSet !== undefined) {
    const offerSetErrors = validateOfferSet(offer.offerSet)
    if (offerSetErrors.length > 0) {
      const messages = offerSetErrors.map(e => `[${e.code}] ${e.message}`).join('; ')
      return {
        error: `POLICY: offerSet validation failed: ${messages}`
      }
    }
  }

  return { offer }
}



// =============================================================================
// Automation Tag Extraction
// =============================================================================

/**
 * Extract automation trigger tags from text.
 * Tags match: #<letters|numbers|_-|:|.>
 * 
 * @param text - Text to extract tags from
 * @returns Deduplicated array of tags in order of first appearance (preserves case)
 */
export function extractAutomationTags(text: string): string[] {
  if (!text) return []
  
  // Match #tag patterns: # followed by alphanumeric, underscores, hyphens, colons, dots
  const tagPattern = /#[a-zA-Z0-9_\-:.]+/g
  const matches = text.match(tagPattern)
  
  if (!matches) return []
  
  // Deduplicate while preserving order of first appearance
  const seen = new Set<string>()
  const result: string[] = []
  
  for (const tag of matches) {
    if (!seen.has(tag)) {
      seen.add(tag)
      result.push(tag)
    }
  }
  
  return result
}

/**
 * Automation metadata for capsule-bound storage
 */
interface AutomationMetadata {
  /** Automation trigger tags */
  tags: string[]
  /** Source of tags: 'encrypted' | 'plaintext' | 'both' */
  tagSource: 'encrypted' | 'plaintext' | 'both' | 'none'
  /** Receiver has final authority over automation execution */
  receiverHasFinalAuthority: true
}

/**
 * Build automation metadata from message content
 */
function buildAutomationMetadata(
  encryptedMessage: string | undefined,
  plaintextMessage: string
): AutomationMetadata {
  const encryptedTags = extractAutomationTags(encryptedMessage || '')
  const plaintextTags = extractAutomationTags(plaintextMessage)
  
  // Combine tags, preferring encrypted source
  const allTagsSet = new Set<string>()
  const tags: string[] = []
  
  // Add encrypted tags first (preferred source)
  for (const tag of encryptedTags) {
    if (!allTagsSet.has(tag)) {
      allTagsSet.add(tag)
      tags.push(tag)
    }
  }
  
  // Add plaintext tags that aren't already present
  for (const tag of plaintextTags) {
    if (!allTagsSet.has(tag)) {
      allTagsSet.add(tag)
      tags.push(tag)
    }
  }
  
  // Determine tag source
  let tagSource: AutomationMetadata['tagSource'] = 'none'
  if (encryptedTags.length > 0 && plaintextTags.length > 0) {
    tagSource = 'both'
  } else if (encryptedTags.length > 0) {
    tagSource = 'encrypted'
  } else if (plaintextTags.length > 0) {
    tagSource = 'plaintext'
  }
  
  return {
    tags,
    tagSource,
    receiverHasFinalAuthority: true
  }
}

// =============================================================================
// Policy Validation
// =============================================================================

/**
 * Validate qBEAP build against policy requirements
 * Returns error string if validation fails, null if valid
 */
function validateQBeapPolicy(
  config: BeapPackageConfig,
  automationMeta: AutomationMetadata
): string | null {
  const policy = config.policy || {}
  const hasEncryptedMessage = config.encryptedMessage && config.encryptedMessage.trim().length > 0
  
  // Check: Encrypted message required by policy
  if (policy.requiresEncryptedMessage && !hasEncryptedMessage) {
    return 'POLICY: Encrypted message required for this private build.'
  }
  
  // Check: Private triggers must be in encrypted only
  if (policy.requiresPrivateTriggersInEncryptedOnly && hasEncryptedMessage) {
    const plaintextTags = extractAutomationTags(config.messageBody)
    if (plaintextTags.length > 0) {
      return 'POLICY: Automation tags in plaintext are forbidden when encrypted message exists. Move tags to encrypted message only.'
    }
  }
  
  return null
}

/**
 * Fail closed before qBEAP crypto if extracted attachment semantic content would appear
 * in the transport-visible plaintext field.
 *
 * `messageBody` and `encryptedMessage` are separate designated fields; the same
 * user-authored text may legitimately appear in both — that is not a leak and
 * must not be flagged by comparing those two strings.
 */
export function checkQbeapTransportChannelSafety(
  config: Pick<BeapPackageConfig, 'messageBody' | 'encryptedMessage' | 'attachments'>,
  transportPlaintextNormalized: string,
): string | null {
  try {
    assertNoSemanticContentInTransport(
      transportPlaintextNormalized,
      config.attachments ?? [],
    )
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  return null
}

// =============================================================================
// Compose (step 9): desktop main builds, seals, signs and delivers
// =============================================================================
//
// The client prepares content only (URL normalisation, transport-leak and policy checks,
// processing-event offer, automation metadata) and calls `beap.composeAndSend`. No key material,
// no package building and no signing happen here (design 3.1, 3.2, 4.4).

/** Parameters of main `beap.composeAndSend` (mirror of electron main beap/composeAndSend.ts). */
export interface ComposeAndSendParams {
  encoding: 'qBEAP' | 'pBEAP'
  handshakeId: string
  content?: Record<string, unknown>
  publicText?: string
  attachments?: Array<{ class?: string; mime: string; data_b64: string }>
  inner?: Record<string, unknown>
  processingEvents?: unknown
  policy?: Record<string, unknown>
  purpose?: 'message' | 'sandbox_clone'
  delivery:
    | { method: 'p2p' }
    | { method: 'email'; to?: string; subject?: string; bodyText?: string; fromAccountId?: string }
    | { method: 'download' }
  _beapMsgId?: string
}

/** Result of main `beap.composeAndSend`; p2p results carry the queue/relay fields as before. */
export type ComposeAndSendRpcResult = Omit<SendBeapViaP2PResult, 'code'> & {
  code?: string
  encoding?: 'qBEAP' | 'pBEAP'
  package_id?: string
  filename?: string
  packageJson?: string
  outbound_debug?: OutboundRequestDebugSnapshot
}

/**
 * Make a value canonical-JSON-safe for main (I-JSON subset): drop `undefined`, turn numbers that
 * are not safe integers into strings, keep everything else.
 */
export function toCanonicalJsonSafe(v: unknown): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isSafeInteger(v) ? v : String(v)
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : toCanonicalJsonSafe(x)))
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === undefined || typeof x === 'function') continue
      out[k] = toCanonicalJsonSafe(x)
    }
    return out
  }
  return null
}

const QBEAP_DEFAULT_BODY = 'Private BEAP™ package attached. Open with a BEAP-compatible client.'

function attachmentMetadata(config: BeapPackageConfig) {
  return (
    config.attachments?.map((att) => ({
      id: att.id,
      originalName: att.originalName,
      originalSize: att.originalSize,
      originalType: att.originalType,
      semanticExtracted: att.semanticExtracted,
      semanticContent: att.semanticContent,
      encryptedRef: att.encryptedRef,
      previewRef: att.previewRef,
      rasterProof: att.rasterProof,
      isMedia: att.isMedia,
    })) || []
  )
}

function emailTarget(config: BeapPackageConfig): string | undefined {
  return config.recipientMode === 'private'
    ? config.selectedRecipient?.receiver_email_list?.[0] || config.emailTo
    : config.emailTo
}

/**
 * Map a composer config to `beap.composeAndSend` parameters (pure; no transport). Returns an error
 * for configs main must not receive (no handshake, policy violation, transport leak).
 */
export function prepareComposeParams(
  config: BeapPackageConfig,
): { ok: true; params: ComposeAndSendParams } | { ok: false; error: string; code?: string } {
  const validation = validatePackageConfig(config)
  if (!validation.valid) return { ok: false, error: validation.errors.join('; ') }
  const handshakeId = config.selectedRecipient?.handshake_id?.trim() || ''
  const method = config.deliveryMethod

  const processing = resolveProcessingEventOffer(config.processingEvents)
  if ('error' in processing) return { ok: false, error: processing.error }
  const offer = processing.offer

  let delivery: ComposeAndSendParams['delivery']
  if (method === 'p2p') delivery = { method: 'p2p' }
  else if (method === 'download') delivery = { method: 'download' }
  else if (method === 'email') {
    const to = emailTarget(config)
    if (!to) return { ok: false, error: 'No email address available for delivery' }
    const transportText = config.messageBody?.trim() || ''
    delivery = {
      method: 'email',
      to,
      subject: config.subject || 'BEAP™ Secure Message',
      bodyText:
        config.recipientMode === 'private'
          ? transportText.length < 10
            ? QBEAP_DEFAULT_BODY
            : transportText
          : config.messageBody || 'BEAP™ Public package attached.',
    }
  } else {
    return { ok: false, error: `Unknown delivery method: ${String(method)}` }
  }

  if (config.recipientMode === 'private') {
    if (!handshakeId) return { ok: false, error: 'SECURITY: qBEAP requires handshake binding. No handshake_id available.' }
    const hasEncryptedMessage = !!(config.encryptedMessage && config.encryptedMessage.trim().length > 0)
    const authNorm = normalizeUrls(hasEncryptedMessage ? config.encryptedMessage! : config.messageBody)
    const transportNorm = normalizeUrls(config.messageBody)
    const leak = checkQbeapTransportChannelSafety(config, transportNorm.normalizedText)
    if (leak) return { ok: false, error: leak }
    const automation = buildAutomationMetadata(config.encryptedMessage, config.messageBody)
    const policyError = validateQBeapPolicy(config, automation)
    if (policyError) return { ok: false, error: policyError }
    const urlRefs: ExtractedUrl[] = Object.values(
      [...authNorm.extractedUrls, ...transportNorm.extractedUrls].reduce<Record<string, ExtractedUrl>>((acc, u) => {
        acc[u.normalizedUrl] ??= u
        return acc
      }, {}),
    )

    // Sealed artefacts: original files first, then raster pages; the sealed content maps indexes.
    const attachments: NonNullable<ComposeAndSendParams['attachments']> = []
    const artefactIndex: Array<Record<string, unknown>> = []
    for (const f of config.originalFiles ?? []) {
      artefactIndex.push({ index: attachments.length, class: 'original', attachmentId: f.attachmentId, filename: f.filename, mime: f.mime })
      attachments.push({ class: 'original', mime: f.mime, data_b64: f.base64 })
    }
    for (const r of config.rasterArtefacts ?? []) {
      artefactIndex.push({
        index: attachments.length,
        class: 'rendered',
        attachmentId: r.attachmentId,
        artefactRef: r.artefactRef,
        page: r.page,
        mime: r.mime,
        width: r.width,
        height: r.height,
      })
      attachments.push({ class: 'rendered', mime: r.mime, data_b64: r.base64 })
    }

    const content = toCanonicalJsonSafe({
      subject: config.subject || 'BEAP™ Message',
      body: authNorm.normalizedText,
      transport_plaintext: transportNorm.normalizedText,
      has_authoritative_encrypted: hasEncryptedMessage,
      normalized_url_refs: urlRefs.map((u) => ({ url: u.normalizedUrl, scheme: u.scheme })),
      attachments: attachmentMetadata(config),
      artefacts: artefactIndex,
      automation,
      // D15: the receiver's display name and organisation travel sealed, not in a cleartext header.
      receiver: {
        display_name: config.selectedRecipient?.receiver_display_name ?? null,
        organization: config.selectedRecipient?.receiver_organization ?? null,
      },
      ...(config.sessionImportArtefact
        ? { session_import_artefact: stripAgentBoxesFromGrids(config.sessionImportArtefact) }
        : {}),
      ...(config.contentProvenance ? { content_provenance: config.contentProvenance } : {}),
    }) as Record<string, unknown>

    const inner = toCanonicalJsonSafe({
      schema_version: 1,
      processing_events: offer,
      retention_declarations: {
        semantic: offer.declarations.find((d) => d.class === 'semantic')?.retention ?? 'NONE',
        actuating: offer.declarations.find((d) => d.class === 'actuating')?.retention ?? 'NONE',
      },
      ...(config.inboxResponsePathMetadata ? { inbox_response_path: config.inboxResponsePathMetadata } : {}),
    }) as Record<string, unknown>

    return {
      ok: true,
      params: {
        encoding: 'qBEAP',
        handshakeId,
        content,
        attachments,
        inner,
        policy: toCanonicalJsonSafe(config.policy ?? {}) as Record<string, unknown>,
        purpose: config.inboxResponsePathMetadata?.sandbox_clone === true ? 'sandbox_clone' : 'message',
        delivery,
        ...(config._beapMsgId ? { _beapMsgId: config._beapMsgId } : {}),
      },
    }
  }

  // pBEAP: signed by this side's handshake key (publisher keys arrive with WR Code, step 13).
  if (!handshakeId) {
    return {
      ok: false,
      code: 'PBEAP_SIGNER_UNAVAILABLE',
      error: 'Public BEAP packages need a handshake to sign with until publisher keys are available.',
    }
  }
  if (method === 'p2p') return { ok: false, error: 'Public BEAP packages are sent by email or download.' }
  const pNorm = normalizeUrls(config.messageBody)
  const publicPayload = toCanonicalJsonSafe({
    subject: config.subject || 'BEAP Public Message',
    body: pNorm.normalizedText,
    normalized_url_refs: pNorm.extractedUrls.map((u) => ({ url: u.normalizedUrl, scheme: u.scheme })),
    attachments: attachmentMetadata(config),
    audit_notice: 'This is a public BEAP package. Content is not encrypted and is fully auditable.',
    ...(config.sessionImportArtefact
      ? { session_import_artefact: stripAgentBoxesFromGrids(config.sessionImportArtefact) }
      : {}),
    ...(config.contentProvenance ? { content_provenance: config.contentProvenance } : {}),
  })
  return {
    ok: true,
    params: {
      encoding: 'pBEAP',
      handshakeId,
      // The public payload travels as JSON text in payload.text (UTF-8, signed).
      publicText: JSON.stringify(publicPayload),
      attachments: (config.rasterArtefacts ?? []).map((r) => ({ mime: r.mime, data_b64: r.base64 })),
      processingEvents: toCanonicalJsonSafe(offer),
      policy: toCanonicalJsonSafe(config.policy ?? {}) as Record<string, unknown>,
      delivery,
      ...(config._beapMsgId ? { _beapMsgId: config._beapMsgId } : {}),
    },
  }
}

/** Packages are built in desktop main; this client never builds one. */
export async function buildPackage(_config: BeapPackageConfig): Promise<PackageBuildResult> {
  return {
    success: false,
    code: 'BUILD_IN_MAIN',
    error: 'BEAP packages are built by the desktop app. Use executeDeliveryAction (beap.composeAndSend).',
  }
}

/**
 * Adapts PackageBuildResult to the canonical BeapBuildResult type.
 */
function toBeapBuildResult(result: PackageBuildResult): BeapBuildResult {
  return { success: false, error: result.error || 'Build failed', silentMode: false }
}

/** @deprecated Packages are built in desktop main (beap.composeAndSend). */
export async function buildDraftEmailPackage(config: BeapPackageConfig): Promise<BeapBuildResult> {
  return toBeapBuildResult(await buildPackage(config))
}

function saveDownload(json: string, filename: string): void {
  if (typeof document === 'undefined') return
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

/**
 * Send a plain email (no BEAP package) through the connected account: used for "email mode"
 * replies to senders without a handshake. The body is the user's text, as before.
 */
export async function sendPlainEmail(args: { to: string; subject: string; body: string }): Promise<DeliveryResult> {
  const payload = { to: args.to, subject: args.subject, body: args.body, attachments: [] as unknown[] }
  let res: { ok: boolean; error?: string } | null = null
  try {
    if (typeof window !== 'undefined' && typeof (window as any).email?.sendBeapEmail === 'function') {
      res = await (window as any).email.sendBeapEmail(payload)
    } else if ((globalThis as any).chrome?.runtime?.sendMessage) {
      res = await new Promise((resolve) => {
        ;(globalThis as any).chrome.runtime.sendMessage({ type: 'EMAIL_SEND_BEAP', ...payload }, (r: any) =>
          resolve(r ? { ok: !!r.ok, error: r.error } : { ok: false, error: 'No response' }),
        )
      })
    }
  } catch (e) {
    res = { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (res?.ok) return { success: true, action: 'sent', message: `Email sent to ${args.to}`, details: { to: args.to } }
  return { success: false, action: 'sent', message: res?.error || 'Email not available' }
}

/** Map a p2p `beap.composeAndSend` result to the UI DeliveryResult (same rules as before step 9). */
export function mapP2PComposeResult(result: ComposeAndSendRpcResult): DeliveryResult {
  const rpc = result
  if (rpc.success === true && rpc.delivered === false) {
    const relayQueued =
      rpc.code === 'QUEUED_RECIPIENT_OFFLINE' ||
      rpc.coordinationRelayDelivery === 'queued_recipient_offline' ||
      (rpc.queued === true && rpc.relayTransportAccepted === true)
    if (!relayQueued) {
      const msg = rpc.error || `P2P delivery not confirmed (code: ${rpc.code ?? 'unknown'})`
      return {
        success: false,
        action: 'sent',
        message: msg,
        clientSendFailureDebug: { kind: 'client_send_failure', phase: 'p2p_transport', message: msg },
        ...(rpc.outbound_debug && { p2pOutboundDebug: rpc.outbound_debug }),
      }
    }
  }
  if (result?.success) {
    const relay = result.coordinationRelayDelivery
    const queuedOffline =
      relay === 'queued_recipient_offline' || result.code === 'QUEUED_RECIPIENT_OFFLINE' || result.queued === true
    const ingestConfirmed = result.recipient_ingest_confirmed === true
    return {
      success: true,
      action: 'sent',
      message: queuedOffline ? 'Queued — recipient offline (saved at relay; not live delivery).' : 'Message sent',
      delivered: rpc.delivered !== false,
      code: result.code,
      recipientIngestConfirmed: ingestConfirmed,
      ...(!ingestConfirmed && { p2pRelayAcceptedPendingIngest: true }),
      ...(queuedOffline && { queued: true as const }),
      ...(relay && { coordinationRelayDelivery: relay }),
    }
  }
  // 403 sandbox_entitlement_required — distinct from generic REQUEST_INVALID failures.
  if (result?.http_status === 403 && result?.response_body_snippet) {
    try {
      const b = JSON.parse(result.response_body_snippet) as Record<string, unknown>
      if (typeof b.error === 'string' && b.error === 'sandbox_entitlement_required') {
        return {
          success: false,
          action: 'sent',
          message: 'sandbox_entitlement_required',
          code: 'SANDBOX_ENTITLEMENT_REQUIRED',
          queued: false,
          ...(typeof b.upgrade_url === 'string' ? { upgradeUrl: b.upgrade_url } : {}),
        }
      }
    } catch {
      // non-JSON body — fall through to generic handler
    }
  }
  const errMsg = result?.error ?? 'P2P delivery failed'
  const terminalCodes = new Set(['REQUEST_INVALID', 'PAYLOAD_TOO_LARGE', 'RELAY_TYPE_NOT_ALLOWED', 'OUT_OF_BAND_REQUIRED'])
  if (result?.code && terminalCodes.has(result.code)) {
    const lines: string[] = [errMsg]
    if (typeof result.http_status === 'number') lines.push(`(HTTP ${result.http_status})`)
    if (result.response_body_snippet?.trim()) {
      lines.push('')
      lines.push(result.response_body_snippet.trim())
    }
    const msgJoined = lines.join('\n')
    return {
      success: false,
      action: 'sent',
      message: msgJoined,
      code: result.code,
      queued: false,
      ...(result.outbound_debug && { p2pOutboundDebug: result.outbound_debug }),
      ...(result.derived_outgoing_relay_capsule_type !== undefined && {
        derivedOutgoingRelayCapsuleType: result.derived_outgoing_relay_capsule_type,
      }),
      ...(!result.outbound_debug && {
        clientSendFailureDebug: { kind: 'client_send_failure', phase: 'p2p_transport', message: msgJoined },
      }),
    }
  }
  const mayRetry = result?.queued !== false
  if (result?.code === 'BACKOFF_WAIT') {
    const prev = result.last_queue_error?.trim()
    const lines: string[] = [errMsg]
    if (prev) {
      lines.push('')
      lines.push('Underlying issue:')
      lines.push(prev)
    }
    if (typeof result.remaining_ms === 'number' && result.remaining_ms > 0) {
      lines.push('')
      lines.push(`Retry available in ~${Math.max(1, Math.ceil(result.remaining_ms / 1000))}s`)
    }
    if (typeof result.retry_count === 'number' && typeof result.max_retries === 'number') {
      lines.push(`(queue: ${result.retry_count} / ${result.max_retries} retries)`)
    }
    const p2pCooldownUntilMs =
      typeof result.remaining_ms === 'number' && result.remaining_ms > 0 ? Date.now() + result.remaining_ms : undefined
    const backoffMsg = lines.join('\n')
    return {
      success: false,
      action: 'sent',
      message: backoffMsg,
      code: 'BACKOFF_WAIT',
      queued: mayRetry,
      ...(p2pCooldownUntilMs !== undefined && { p2pCooldownUntilMs }),
      ...(result.outbound_debug && { p2pOutboundDebug: result.outbound_debug }),
      ...(!result.outbound_debug && {
        clientSendFailureDebug: { kind: 'client_send_failure', phase: 'p2p_transport', message: backoffMsg },
      }),
    }
  }
  const message = !mayRetry || /retry/i.test(errMsg) ? errMsg : `${errMsg} — queued for retry`
  return {
    success: false,
    action: 'sent',
    message,
    queued: mayRetry,
    ...(result?.code && { code: result.code }),
    ...(result?.outbound_debug && { p2pOutboundDebug: result.outbound_debug }),
    ...(!result?.outbound_debug && {
      clientSendFailureDebug: { kind: 'client_send_failure', phase: 'p2p_transport', message },
    }),
  }
}

/** Compose-time refusals from main that must not be retried by the queue UI. */
const COMPOSE_TERMINAL_CODES = new Set([
  'INVALID_PARAMS',
  'INVALID_SEND_SOURCE',
  'HANDSHAKE_INACTIVE',
  'HANDSHAKE_NOT_FOUND',
  'HANDSHAKE_KEYS_MISSING',
  'PEER_KEYS_NOT_PINNED',
  'NO_P2P_ENDPOINT',
  'BEAP_FORMAT',
  'BEAP_LIMIT',
  'BUILD_FAILED',
  'SANDBOX_DATA_EGRESS_FORBIDDEN',
])

/**
 * Send: prepare content here, then desktop main builds, seals, signs and delivers
 * (`beap.composeAndSend`).
 */
export async function executeDeliveryAction(config: BeapPackageConfig): Promise<DeliveryResult> {
  const action: DeliveryResult['action'] = config.deliveryMethod === 'download' ? 'downloaded' : 'sent'
  const prepared = prepareComposeParams(config)
  if (!prepared.ok) {
    console.error('[BEAP-SEND] Compose preparation failed:', prepared.error)
    return {
      success: false,
      action,
      message: prepared.error,
      ...(prepared.code && { code: prepared.code }),
      queued: false,
      clientSendFailureDebug: { kind: 'client_send_failure', phase: 'package_build', message: prepared.error },
    }
  }
  let result: ComposeAndSendRpcResult
  try {
    const { composeAndSendBeap } = await import('../../handshake/handshakeRpc')
    result = (await composeAndSendBeap(prepared.params as unknown as Record<string, unknown>)) as ComposeAndSendRpcResult
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Send failed'
    return {
      success: false,
      action,
      message: msg,
      clientSendFailureDebug: { kind: 'client_send_failure', phase: 'transport_exception', message: msg },
    }
  }
  if (!result || typeof result !== 'object') {
    return { success: false, action, message: 'Empty response from the desktop app' }
  }
  const encodingLabel = prepared.params.encoding
  if (!result.success && result.code && COMPOSE_TERMINAL_CODES.has(result.code)) {
    const msg = result.error || 'Send refused'
    return {
      success: false,
      action,
      message: msg,
      code: result.code,
      queued: false,
      clientSendFailureDebug: { kind: 'client_send_failure', phase: 'package_build', message: msg },
    }
  }
  switch (prepared.params.delivery.method) {
    case 'download': {
      if (!result.success || typeof result.packageJson !== 'string') {
        return { success: false, action, message: result.error || 'Package build failed', ...(result.code && { code: result.code }) }
      }
      const filename = result.filename || 'package.beap'
      saveDownload(result.packageJson, filename)
      const label = config.recipientMode === 'private' ? `for ${config.selectedRecipient?.receiver_display_name}` : '(PUBLIC distribution)'
      return { success: true, action, message: `BEAP™ ${encodingLabel} package downloaded ${label}`, details: { filename } }
    }
    case 'email': {
      if (!result.success) {
        return { success: false, action, message: result.error || 'Email delivery failed', ...(result.code && { code: result.code }) }
      }
      const to = (prepared.params.delivery as { to?: string }).to
      const recipientLabel =
        config.recipientMode === 'private'
          ? `${config.selectedRecipient?.receiver_display_name} (${config.selectedRecipient?.receiver_fingerprint_short})`
          : to
      return {
        success: true,
        action,
        message: `BEAP™ ${encodingLabel} package sent to ${recipientLabel}`,
        details: { to, filename: result.filename },
      }
    }
    case 'p2p': {
      const mapped = mapP2PComposeResult(result)
      if (!mapped.success) console.error('[BEAP-SEND] P2P transport failed:', mapped.message, mapped.clientSendFailureDebug)
      return mapped
    }
  }
}

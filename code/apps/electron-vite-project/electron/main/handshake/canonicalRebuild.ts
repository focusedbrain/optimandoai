/**
 * Gate 2 — Canonical Rebuild for Handshake Capsules
 *
 * Accepts a raw parsed JSON object (unknown), validates every field against
 * a strict allowlist, rejects if any denied field is present, then returns
 * a NEWLY CONSTRUCTED canonical capsule. The original object is never passed
 * downstream — only the rebuilt canonical object enters the Trusted Zone.
 *
 * Security invariants:
 *   - Only explicitly listed fields survive the rebuild
 *   - Denied fields (context_blocks, data, payload, etc.) cause immediate rejection
 *
 * Internal handshake wire (handshake_type === 'internal'):
 *   - sender_device_id, receiver_device_id, sender/receiver_device_role,
 *     sender/receiver_computer_name are required after sanitization
 *   - Pair must pass {@link validateInternalEndpointPairDistinct} (distinct ids, roles, names)
 * Standard / external: those fields remain optional for backward compatibility.
 *   - All strings are NFC-normalized and control-char stripped
 *   - Emails are validated
 *   - Size limit: 64KB on serialized input
 *   - context_block_proofs carry only SHA-256 hashes, never content
 */

import { normalizeNFC, stripControlChars, isValidEmail } from './sanitize'
import { wireDeclaresSamePrincipal } from './samePrincipalWire'
import { validateInternalEndpointPairDistinct } from '../../../../../packages/shared/src/handshake/internalEndpointValidation'
import { parseCanonicalEnvelope, parseHandshakeV4Wire } from '@repo/ingestion-core'
import { coreHashV4, viewFromCoreV4 } from './coreV4'
import type { WrCanonicalEnvelope } from '@repo/ingestion-core'

/**
 * Mirrors `SEALED_SERVICE_RPC_ENVELOPE_TYPE` / `SEALED_SERVICE_RPC_SCHEMA_VERSION`
 * (serviceRpc/sealedServiceRpc.ts). Duplicated as local literals — not imported — so Gate 2
 * never pulls in the crypto-backed sealing module (self-contained allowlist rebuild;
 * these two values are non-secret markers, not key material).
 */
const SEALED_SERVICE_RPC_ENVELOPE_TYPE = 'sealed_service_rpc_v1' as const
const SEALED_SERVICE_RPC_SCHEMA_VERSION = 1 as const

// ── Max input size ──

const MAX_INPUT_BYTES = 64 * 1024

// ── Result type ──

export type RebuildResult =
  | { ok: true; capsule: HandshakeCapsuleCanonical }
  | { ok: false; reason: string; field?: string }

// ── Canonical capsule type (output of Gate 2) ──

export interface CanonicalSenderIdentity {
  readonly email: string
  readonly iss: string
  readonly sub: string
  readonly email_verified: true
  readonly wrdesk_user_id: string
}

export interface CanonicalTierSignals {
  readonly plan: 'free' | 'pro' | 'publisher' | 'enterprise'
  readonly hardwareAttestation: { verified: true; fresh: boolean; attestedAt: string } | null
  readonly dnsVerification: { verified: true; domain: string } | null
  readonly wrStampStatus: { verified: true; stampId: string } | null
}

export interface ContextBlockProof {
  readonly block_id: string
  readonly block_hash: string
}

export interface CanonicalReceiverIdentity {
  readonly email: string
  readonly iss: string
  readonly sub: string
  readonly email_verified: true
  readonly wrdesk_user_id: string
}

export interface HandshakeCapsuleCanonical {
  readonly schema_version: 1 | 2 | 4
  /** v4 only: the original wire, byte-faithful; enforcement verifies it and checks this view against it. */
  readonly wire_v4?: unknown
  readonly capsule_type: 'initiate' | 'accept' | 'refresh' | 'revoke' | 'context_sync'
  readonly handshake_id: string
  readonly relationship_id: string
  readonly sender_id: string
  readonly sender_wrdesk_user_id: string
  readonly sender_email: string
  readonly receiver_id: string
  readonly receiver_email: string
  readonly senderIdentity: CanonicalSenderIdentity
  readonly receiverIdentity: CanonicalReceiverIdentity | null
  readonly capsule_hash: string
  readonly context_hash: string
  readonly context_commitment: string | null
  readonly nonce: string
  readonly timestamp: string
  readonly seq: number
  readonly external_processing: 'none' | 'local_only'
  readonly reciprocal_allowed: boolean
  readonly tierSignals: CanonicalTierSignals
  readonly wrdesk_policy_hash: string
  readonly wrdesk_policy_version: string
  readonly sharing_mode?: 'receive-only' | 'reciprocal'
  readonly prev_hash?: string
  readonly context_block_proofs?: ReadonlyArray<ContextBlockProof>
  readonly context_blocks?: ReadonlyArray<CanonicalContextBlock>
  /** context_sync only — E2E-sealed `context_blocks[].content` (ciphertext); see contextSyncSeal.ts */
  /** v1 envelope (legacy path) or, from a v4 core, the WR-KEM/1 object {kem, nonce, ct}. */
  readonly context_blocks_sealed?: CanonicalSealedContextBlocksEnvelope | CanonicalSealedContextV4
  readonly p2p_endpoint?: string | null
  readonly p2p_auth_token?: string | null
  /** Ed25519 public key (64-char hex) — envelope, not in capsule_hash */
  readonly sender_public_key?: string
  /** Ed25519 signature over capsule_hash (128-char hex) */
  readonly sender_signature?: string
  /** Acceptor's signature over initiator's capsule_hash (128-char hex) — accept only */
  readonly countersigned_hash?: string
  /** X25519 public key (base64, 32 bytes) for qBEAP key agreement */
  readonly sender_x25519_public_key_b64?: string
  /** ML-KEM-768 public key (base64, 1184 bytes) for post-quantum key agreement */
  readonly sender_mlkem768_public_key_b64?: string
  /** Coordination / internal routing — advisory, not in capsule_hash */
  readonly handshake_type?: 'internal' | 'standard'
  readonly sender_device_id?: string
  readonly receiver_device_id?: string
  readonly sender_device_role?: 'host' | 'sandbox'
  readonly receiver_device_role?: 'host' | 'sandbox'
  readonly sender_computer_name?: string
  readonly receiver_computer_name?: string
  /**
   * Internal initiate capsules only — 6-digit decimal pairing code of the intended
   * receiver device. Sole peer identifier under the pairing-code routing model;
   * not part of capsule_hash / context_hash inputs (advisory routing field).
   */
  readonly receiver_pairing_code?: string
  /**
   * Canonical v3 signed core envelope (Phase 2) — preserve-unknown
   * passthrough, verified fail-closed in enforcement.ts. Never stripped,
   * never reordered [VII.3.4–3.6].
   */
  readonly wr_canonical_v3?: WrCanonicalEnvelope
}

export interface CanonicalContextBlock {
  readonly block_id: string
  readonly block_hash: string
  readonly scope_id: string | null
  readonly type: string
  readonly content: string | Record<string, unknown> | null
}

/**
 * Structural mirror of `SealedServiceRpcEnvelope` (serviceRpc/sealedServiceRpc.ts) —
 * duplicated here (not imported) so Gate 2 stays a self-contained allowlist rebuild
 * with no dependency on the crypto-backed sealing module.
 */
export interface CanonicalSealedContextBlocksEnvelope {
  readonly envelope_type: string
  readonly schema_version: number
  readonly handshake_id: string
  readonly sender_device_id: string
  readonly receiver_device_id: string
  readonly sender_ephemeral_x25519_pub_b64: string
  readonly salt_b64: string
  readonly nonce_b64: string
  readonly ciphertext_b64: string
}

// ── Denied fields — presence triggers immediate rejection ──
// NOTE: context_blocks is NOT denied — it is validated structurally
// and extracted separately. Raw content fields (data, payload, etc.)
// remain denied to prevent arbitrary data injection.

const DENIED_FIELDS: ReadonlySet<string> = new Set([
  'data',
  'payload',
  'body',
  'content',
  'attachment',
  'attachments',
  'file',
  'files',
  'binary',
  'script',
  'code',
  'html',
  'exec',
  'command',
  'eval',
])

// ── Field validation rules ──

type FieldRule =
  | { type: 'literal'; value: unknown }
  | { type: 'enum'; values: readonly unknown[] }
  | { type: 'regex'; pattern: RegExp; maxLength?: number }
  | { type: 'email' }
  | { type: 'iso8601' }
  | { type: 'integer'; min?: number; max?: number }
  | { type: 'boolean' }
  | { type: 'string'; maxLength: number }

const FIELD_RULES: Record<string, FieldRule> = {
  schema_version: { type: 'enum', values: [1, 2] },
  // v4: only reachable through rebuildFromWireV4 (the view of a v4 core), never from a flat capsule.
  schema_version_v4: { type: 'enum', values: [4] },
  capsule_type: { type: 'enum', values: ['initiate', 'accept', 'refresh', 'revoke', 'context_sync'] },
  handshake_id: { type: 'regex', pattern: /^hs-[a-f0-9-]{1,128}$/, maxLength: 136 },
  relationship_id: { type: 'regex', pattern: /^rel[-:][a-f0-9-]{1,128}$/, maxLength: 136 },
  sender_id: { type: 'regex', pattern: /^[a-zA-Z0-9_@.+-]{1,256}$/, maxLength: 256 },
  sender_wrdesk_user_id: { type: 'regex', pattern: /^[a-zA-Z0-9_@.+-]{1,256}$/, maxLength: 256 },
  sender_email: { type: 'email' },
  receiver_id: { type: 'regex', pattern: /^[a-zA-Z0-9_@.+-]{1,256}$/, maxLength: 256 },
  receiver_email: { type: 'email' },
  capsule_hash: { type: 'regex', pattern: /^[a-f0-9]{64}$/ },
  context_hash: { type: 'regex', pattern: /^[a-f0-9]{64}$/ },
  nonce: { type: 'regex', pattern: /^[a-f0-9]{64}$/ },
  timestamp: { type: 'iso8601' },
  seq: { type: 'integer', min: 0, max: 2_147_483_647 },
  external_processing: { type: 'enum', values: ['none', 'local_only'] },
  reciprocal_allowed: { type: 'boolean' },
  wrdesk_policy_hash: { type: 'string', maxLength: 256 },
  wrdesk_policy_version: { type: 'string', maxLength: 128 },
  sharing_mode: { type: 'enum', values: ['receive-only', 'reciprocal'] },
  prev_hash: { type: 'regex', pattern: /^[a-f0-9]{64}$/ },
  p2p_endpoint: { type: 'string', maxLength: 512 },
  p2p_auth_token: { type: 'string', maxLength: 128 },
  sender_public_key: { type: 'regex', pattern: /^[a-f0-9]{64}$/ },
  sender_signature: { type: 'regex', pattern: /^[a-f0-9]{128}$/ },
  countersigned_hash: { type: 'regex', pattern: /^[a-f0-9]{128}$/ },
  sender_x25519_public_key_b64: { type: 'string', maxLength: 64 },
  sender_mlkem768_public_key_b64: { type: 'string', maxLength: 1600 },
  handshake_type: { type: 'enum', values: ['internal', 'standard'] },
  sender_device_id: { type: 'string', maxLength: 256 },
  receiver_device_id: { type: 'string', maxLength: 256 },
  sender_device_role: { type: 'enum', values: ['host', 'sandbox'] },
  receiver_device_role: { type: 'enum', values: ['host', 'sandbox'] },
  sender_computer_name: { type: 'string', maxLength: 512 },
  receiver_computer_name: { type: 'string', maxLength: 512 },
  receiver_pairing_code: { type: 'regex', pattern: /^\d{6}$/, maxLength: 6 },
}

// ── Sender identity validation rules ──

const SENDER_IDENTITY_RULES: Record<string, FieldRule> = {
  email: { type: 'email' },
  iss: { type: 'string', maxLength: 512 },
  sub: { type: 'string', maxLength: 256 },
  email_verified: { type: 'literal', value: true },
  wrdesk_user_id: { type: 'regex', pattern: /^[a-zA-Z0-9_@.+-]{1,256}$/, maxLength: 256 },
}

// ── Tier signals validation rules ──

const TIER_PLAN_VALUES = ['free', 'pro', 'publisher', 'enterprise'] as const

// ── Helpers ──

function sanitizeString(s: string): string {
  return stripControlChars(normalizeNFC(s))
}

function validateField(value: unknown, rule: FieldRule): { valid: boolean; sanitized?: unknown } {
  switch (rule.type) {
    case 'literal':
      return { valid: value === rule.value, sanitized: rule.value }

    case 'enum':
      return { valid: rule.values.includes(value as any), sanitized: value }

    case 'regex': {
      if (typeof value !== 'string') return { valid: false }
      const clean = sanitizeString(value)
      if (rule.maxLength && clean.length > rule.maxLength) return { valid: false }
      return { valid: rule.pattern.test(clean), sanitized: clean }
    }

    case 'email': {
      if (typeof value !== 'string') return { valid: false }
      const clean = sanitizeString(value)
      return { valid: isValidEmail(clean), sanitized: clean }
    }

    case 'iso8601': {
      if (typeof value !== 'string') return { valid: false }
      const clean = sanitizeString(value)
      const ts = Date.parse(clean)
      return { valid: !isNaN(ts), sanitized: clean }
    }

    case 'integer': {
      if (typeof value !== 'number' || !Number.isInteger(value)) return { valid: false }
      if (rule.min !== undefined && value < rule.min) return { valid: false }
      if (rule.max !== undefined && value > rule.max) return { valid: false }
      return { valid: true, sanitized: value }
    }

    case 'boolean':
      return { valid: typeof value === 'boolean', sanitized: value }

    case 'string': {
      if (typeof value !== 'string') return { valid: false }
      const clean = sanitizeString(value)
      if (clean.length > rule.maxLength) return { valid: false }
      return { valid: true, sanitized: clean }
    }

    default:
      return { valid: false }
  }
}

function rebuildSenderIdentity(raw: unknown): { ok: true; identity: CanonicalSenderIdentity } | { ok: false; reason: string; field: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'senderIdentity must be an object', field: 'senderIdentity' }
  }

  const obj = raw as Record<string, unknown>
  const result: Record<string, unknown> = {}

  for (const [key, rule] of Object.entries(SENDER_IDENTITY_RULES)) {
    if (!(key in obj)) {
      return { ok: false, reason: `Missing required field in senderIdentity`, field: `senderIdentity.${key}` }
    }
    const validation = validateField(obj[key], rule)
    if (!validation.valid) {
      return { ok: false, reason: `Invalid value for senderIdentity.${key}`, field: `senderIdentity.${key}` }
    }
    result[key] = validation.sanitized
  }

  return { ok: true, identity: result as unknown as CanonicalSenderIdentity }
}

function rebuildTierSignals(raw: unknown): { ok: true; signals: CanonicalTierSignals } | { ok: false; reason: string; field: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'tierSignals must be an object', field: 'tierSignals' }
  }

  const obj = raw as Record<string, unknown>

  if (!('plan' in obj) || !TIER_PLAN_VALUES.includes(obj.plan as any)) {
    return { ok: false, reason: 'Invalid tierSignals.plan', field: 'tierSignals.plan' }
  }

  const validateAttestation = (val: unknown): { verified: true; fresh: boolean; attestedAt: string } | null => {
    if (val === null || val === undefined) return null
    if (typeof val !== 'object' || Array.isArray(val)) return undefined as any
    const a = val as Record<string, unknown>
    if (a.verified !== true || typeof a.fresh !== 'boolean' || typeof a.attestedAt !== 'string') return undefined as any
    return { verified: true, fresh: a.fresh, attestedAt: sanitizeString(a.attestedAt) }
  }

  const validateDns = (val: unknown): { verified: true; domain: string } | null => {
    if (val === null || val === undefined) return null
    if (typeof val !== 'object' || Array.isArray(val)) return undefined as any
    const d = val as Record<string, unknown>
    if (d.verified !== true || typeof d.domain !== 'string') return undefined as any
    return { verified: true, domain: sanitizeString(d.domain) }
  }

  const validateWrStamp = (val: unknown): { verified: true; stampId: string } | null => {
    if (val === null || val === undefined) return null
    if (typeof val !== 'object' || Array.isArray(val)) return undefined as any
    const w = val as Record<string, unknown>
    if (w.verified !== true || typeof w.stampId !== 'string') return undefined as any
    return { verified: true, stampId: sanitizeString(w.stampId) }
  }

  const hw = validateAttestation(obj.hardwareAttestation)
  if (hw === undefined as any) {
    return { ok: false, reason: 'Invalid tierSignals.hardwareAttestation', field: 'tierSignals.hardwareAttestation' }
  }

  const dns = validateDns(obj.dnsVerification)
  if (dns === undefined as any) {
    return { ok: false, reason: 'Invalid tierSignals.dnsVerification', field: 'tierSignals.dnsVerification' }
  }

  const stamp = validateWrStamp(obj.wrStampStatus)
  if (stamp === undefined as any) {
    return { ok: false, reason: 'Invalid tierSignals.wrStampStatus', field: 'tierSignals.wrStampStatus' }
  }

  return {
    ok: true,
    signals: {
      plan: obj.plan as CanonicalTierSignals['plan'],
      hardwareAttestation: hw,
      dnsVerification: dns,
      wrStampStatus: stamp,
    },
  }
}

function rebuildContextBlockProofs(raw: unknown): { ok: true; proofs: ContextBlockProof[] } | { ok: false; reason: string; field: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'context_block_proofs must be an array', field: 'context_block_proofs' }
  }

  if (raw.length > 1000) {
    return { ok: false, reason: 'context_block_proofs exceeds max count (1000)', field: 'context_block_proofs' }
  }

  const proofs: ContextBlockProof[] = []
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: `Invalid proof entry at index ${i}`, field: `context_block_proofs[${i}]` }
    }

    const e = entry as Record<string, unknown>

    if (typeof e.block_id !== 'string' || !/^blk_[a-f0-9]{1,64}$/.test(sanitizeString(e.block_id))) {
      return { ok: false, reason: `Invalid block_id at index ${i}`, field: `context_block_proofs[${i}].block_id` }
    }

    if (typeof e.block_hash !== 'string' || !/^[a-f0-9]{64}$/.test(sanitizeString(e.block_hash))) {
      return { ok: false, reason: `Invalid block_hash at index ${i}`, field: `context_block_proofs[${i}].block_hash` }
    }

    proofs.push({
      block_id: sanitizeString(e.block_id),
      block_hash: sanitizeString(e.block_hash),
    })
  }

  return { ok: true, proofs }
}

/**
 * When handshake_type is internal, enforce the wire identity invariants the
 * routing layer needs after canonical rebuild.
 *
 * Two acceptable shapes — the same matrix the relay outbound guards
 * (`internalRelayOutboundGuards.collectInternalRelayWireGaps`) and the
 * recipient persistence layer (`internalPersistence.validateInitiateInternalIdentity`)
 * already accept:
 *
 *  1. Pairing-code initiate (current model, `capsule_type === 'initiate'`):
 *       sender_device_id + sender_device_role + sender_computer_name +
 *       receiver_pairing_code (6 digits). Receiver-side device fields are
 *       resolved on the acceptor against the user-typed code, so they are
 *       NOT required on the wire.
 *
 *  2. Legacy full-pair (any capsule type, kept for backwards compatibility
 *     with already-issued capsules and for non-initiate envelopes — accept,
 *     refresh, revoke, context_sync — which the relay routes by both peer
 *     device ids):
 *       full sender + receiver device id / role / computer name pair, and
 *       the pair must pass `validateInternalEndpointPairDistinct`.
 *
 * Standard (non-internal) capsules skip both — optional sender_device_id etc.
 * stay best-effort.
 */
function validateInternalHandshakeWireIfNeeded(
  canonical: Record<string, unknown>,
): RebuildResult | null {
  if (!wireDeclaresSamePrincipal(canonical)) {
    return null
  }

  const sid = canonical.sender_device_id
  const sr = canonical.sender_device_role
  const sname = canonical.sender_computer_name

  if (typeof sid !== 'string' || sid.trim().length === 0) {
    return {
      ok: false,
      reason:
        'Internal handshake capsule requires sender_device_id after canonical rebuild',
      field: 'sender_device_id',
    }
  }
  if (sr !== 'host' && sr !== 'sandbox') {
    return {
      ok: false,
      reason: 'Internal handshake capsule requires sender_device_role (host | sandbox)',
      field: 'sender_device_role',
    }
  }
  if (typeof sname !== 'string' || sname.trim().length === 0) {
    return {
      ok: false,
      reason: 'Internal handshake capsule requires sender_computer_name',
      field: 'sender_computer_name',
    }
  }

  const capsuleType = canonical.capsule_type
  const pairingCode = canonical.receiver_pairing_code
  const hasPairingCode =
    typeof pairingCode === 'string' && /^\d{6}$/.test(pairingCode.trim())

  // Pairing-code initiate shape (current model) — sole peer identifier on the wire.
  if (capsuleType === 'initiate' && hasPairingCode) {
    // Self-pair check between sender_device_id and pairing code is not possible here
    // (we don't know the receiver's device id yet). The acceptor's
    // handshake.accept handler does the equality check against this device's own
    // pairing code from orchestratorModeStore.
    return null
  }

  // Legacy full-pair shape (required for non-initiate envelopes and pre-pairing-code
  // initiate capsules from older peers).
  const rid = canonical.receiver_device_id
  const rr = canonical.receiver_device_role
  const rname = canonical.receiver_computer_name

  if (typeof rid !== 'string' || rid.trim().length === 0) {
    if (capsuleType === 'initiate') {
      return {
        ok: false,
        reason:
          'Internal initiate capsule requires either receiver_pairing_code (6 digits) or a legacy receiver_device_id',
        field: 'receiver_pairing_code',
      }
    }
    return {
      ok: false,
      reason: 'Internal handshake capsule requires receiver_device_id after canonical rebuild',
      field: 'receiver_device_id',
    }
  }
  if (rr !== 'host' && rr !== 'sandbox') {
    return {
      ok: false,
      reason: 'Internal handshake capsule requires receiver_device_role (host | sandbox)',
      field: 'receiver_device_role',
    }
  }
  if (typeof rname !== 'string' || rname.trim().length === 0) {
    return {
      ok: false,
      reason: 'Internal handshake capsule requires receiver_computer_name',
      field: 'receiver_computer_name',
    }
  }

  const pair = validateInternalEndpointPairDistinct(
    { deviceId: sid, deviceRole: sr, computerName: sname },
    { deviceId: rid, deviceRole: rr, computerName: rname },
  )
  if (!pair.ok) {
    return {
      ok: false,
      reason: pair.message ?? 'Invalid internal endpoint pair on capsule wire',
      field: 'handshake_type',
    }
  }

  return null
}

// ── Main entry point ──

/**
 * Handshake v4 (validator output carries `wire_v4`): rebuild from the wire's core ONLY. Every
 * other member of the validated object is ignored. The view gets the same allowlist rebuild as a
 * flat capsule (capsule_hash = core hash, prev_hash = prev_core_hash); the original wire rides
 * along unchanged so enforcement can verify the signature over exactly what the sender signed.
 */
function rebuildFromWireV4(wire: unknown): RebuildResult {
  const parsed = parseHandshakeV4Wire(wire)
  if (!parsed.ok) return { ok: false, reason: `Invalid v4 wire: ${parsed.reason}`, field: 'wire_v4' }
  const core = parsed.wire.core
  const view = viewFromCoreV4(core, coreHashV4(core as unknown as Record<string, unknown>))
  const r = rebuildFlat(view, true)
  if (!r.ok) return r
  return { ok: true, capsule: { ...r.capsule, wire_v4: wire } as HandshakeCapsuleCanonical }
}

export function canonicalRebuild(raw: unknown): RebuildResult {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'wire_v4' in raw) {
    return rebuildFromWireV4((raw as Record<string, unknown>).wire_v4)
  }
  return rebuildFlat(raw, false)
}

function rebuildFlat(raw: unknown, fromV4Core: boolean): RebuildResult {
  // Size check
  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch {
    return { ok: false, reason: 'Input is not serializable', field: 'root' }
  }

  if (Buffer.byteLength(serialized, 'utf-8') > MAX_INPUT_BYTES) {
    return { ok: false, reason: `Input exceeds ${MAX_INPUT_BYTES} byte limit`, field: 'root' }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'Input must be a plain object', field: 'root' }
  }

  const obj = raw as Record<string, unknown>

  // Denied field check — reject if ANY denied field is present
  for (const denied of DENIED_FIELDS) {
    if (denied in obj) {
      return { ok: false, reason: `Denied field present: ${denied}`, field: denied }
    }
  }

  // Validate required top-level fields
  const REQUIRED_FIELDS = [
    'schema_version', 'capsule_type', 'handshake_id', 'relationship_id',
    'sender_id', 'sender_wrdesk_user_id', 'sender_email', 'receiver_id',
    'receiver_email', 'capsule_hash', 'context_hash', 'nonce', 'timestamp',
    'seq', 'external_processing', 'reciprocal_allowed', 'wrdesk_policy_hash',
    'wrdesk_policy_version',
  ]

  const canonical: Record<string, unknown> = {}

  for (const fieldName of REQUIRED_FIELDS) {
    if (!(fieldName in obj)) {
      return { ok: false, reason: `Missing required field: ${fieldName}`, field: fieldName }
    }
    const rule = FIELD_RULES[fieldName === 'schema_version' && fromV4Core ? 'schema_version_v4' : fieldName]
    if (!rule) {
      return { ok: false, reason: `No validation rule for required field: ${fieldName}`, field: fieldName }
    }
    const result = validateField(obj[fieldName], rule)
    if (!result.valid) {
      return { ok: false, reason: `Invalid value for ${fieldName}`, field: fieldName }
    }
    canonical[fieldName] = result.sanitized
  }

  // Validate optional top-level fields
  for (const optField of ['sharing_mode', 'prev_hash'] as const) {
    if (optField in obj && obj[optField] !== undefined) {
      const rule = FIELD_RULES[optField]
      const result = validateField(obj[optField], rule)
      if (!result.valid) {
        return { ok: false, reason: `Invalid value for ${optField}`, field: optField }
      }
      canonical[optField] = result.sanitized
    }
  }

  // Validate senderIdentity (required nested object)
  if (!('senderIdentity' in obj)) {
    return { ok: false, reason: 'Missing required field: senderIdentity', field: 'senderIdentity' }
  }
  const identityResult = rebuildSenderIdentity(obj.senderIdentity)
  if (!identityResult.ok) {
    return identityResult
  }
  canonical.senderIdentity = identityResult.identity

  // Validate tierSignals (required nested object)
  if (!('tierSignals' in obj)) {
    return { ok: false, reason: 'Missing required field: tierSignals', field: 'tierSignals' }
  }
  const tierResult = rebuildTierSignals(obj.tierSignals)
  if (!tierResult.ok) {
    return tierResult
  }
  canonical.tierSignals = tierResult.signals

  // Validate receiverIdentity (optional — null on initiate, populated on accept)
  if ('receiverIdentity' in obj) {
    if (obj.receiverIdentity === null) {
      canonical.receiverIdentity = null
    } else if (obj.receiverIdentity !== undefined) {
      const receiverResult = rebuildSenderIdentity(obj.receiverIdentity)
      if (!receiverResult.ok) {
        return { ok: false, reason: receiverResult.reason.replace('senderIdentity', 'receiverIdentity'), field: receiverResult.field.replace('senderIdentity', 'receiverIdentity') }
      }
      canonical.receiverIdentity = receiverResult.identity
    }
  }
  if (!('receiverIdentity' in canonical)) {
    canonical.receiverIdentity = null
  }

  // Validate p2p_endpoint (optional — URL for P2P context-sync delivery)
  if ('p2p_endpoint' in obj && obj.p2p_endpoint !== undefined && obj.p2p_endpoint !== null) {
    if (typeof obj.p2p_endpoint !== 'string') {
      return { ok: false, reason: 'p2p_endpoint must be a string', field: 'p2p_endpoint' }
    }
    const clean = sanitizeString(obj.p2p_endpoint)
    if (clean.length > 512) {
      return { ok: false, reason: 'p2p_endpoint exceeds max length', field: 'p2p_endpoint' }
    }
    if (clean.length > 0) {
      canonical.p2p_endpoint = clean
    }
  }

  // Validate p2p_auth_token (optional — opaque Bearer secret; UUID or legacy hex)
  if ('p2p_auth_token' in obj && obj.p2p_auth_token !== undefined && obj.p2p_auth_token !== null) {
    if (typeof obj.p2p_auth_token !== 'string') {
      return { ok: false, reason: 'p2p_auth_token must be a string', field: 'p2p_auth_token' }
    }
    const clean = sanitizeString(obj.p2p_auth_token)
    if (clean.length > 128) {
      return { ok: false, reason: 'p2p_auth_token exceeds max length', field: 'p2p_auth_token' }
    }
    if (clean.length > 0 && /^[a-zA-Z0-9._:-]+$/.test(clean)) {
      canonical.p2p_auth_token = clean
    }
  }

  // Validate signature envelope fields (optional — Ed25519 keys/signatures)
  for (const sigField of ['sender_public_key', 'sender_signature', 'countersigned_hash'] as const) {
    if (sigField in obj && obj[sigField] !== undefined && obj[sigField] !== null) {
      const rule = FIELD_RULES[sigField]
      const result = validateField(obj[sigField], rule)
      if (!result.valid) {
        return { ok: false, reason: `Invalid value for ${sigField}`, field: sigField }
      }
      canonical[sigField] = result.sanitized
    }
  }

  // Validate key agreement fields (optional — X25519 and ML-KEM for qBEAP)
  for (const keyField of ['sender_x25519_public_key_b64', 'sender_mlkem768_public_key_b64'] as const) {
    if (keyField in obj && obj[keyField] !== undefined && obj[keyField] !== null) {
      const rule = FIELD_RULES[keyField]
      const result = validateField(obj[keyField], rule)
      if (!result.valid) {
        return { ok: false, reason: `Invalid value for ${keyField}`, field: keyField }
      }
      canonical[keyField] = result.sanitized
    }
  }

  // Internal / coordination routing (optional — preserved for relay + ledger).
  // `receiver_pairing_code` is included so the pairing-code initiate model
  // survives Gate-2 rebuild and reaches the formation pipeline /
  // `validateInternalHandshakeWireIfNeeded`.
  for (const coordField of [
    'handshake_type',
    'sender_device_id',
    'receiver_device_id',
    'sender_device_role',
    'receiver_device_role',
    'sender_computer_name',
    'receiver_computer_name',
    'receiver_pairing_code',
  ] as const) {
    if (coordField in obj && obj[coordField] !== undefined && obj[coordField] !== null) {
      const rule = FIELD_RULES[coordField]
      if (!rule) {
        return { ok: false, reason: `No validation rule for ${coordField}`, field: coordField }
      }
      const result = validateField(obj[coordField], rule)
      if (!result.valid) {
        return { ok: false, reason: `Invalid value for ${coordField}`, field: coordField }
      }
      canonical[coordField] = result.sanitized as never
    }
  }

  const internalWireError = validateInternalHandshakeWireIfNeeded(canonical)
  if (internalWireError) {
    return internalWireError
  }

  // Validate context_commitment (optional — sha-256 hex or null)
  if ('context_commitment' in obj) {
    if (obj.context_commitment === null) {
      canonical.context_commitment = null
    } else if (typeof obj.context_commitment === 'string') {
      const clean = sanitizeString(obj.context_commitment)
      if (!/^[a-f0-9]{64}$/.test(clean)) {
        return { ok: false, reason: 'Invalid context_commitment format', field: 'context_commitment' }
      }
      canonical.context_commitment = clean
    } else {
      return { ok: false, reason: 'context_commitment must be a string or null', field: 'context_commitment' }
    }
  }
  if (!('context_commitment' in canonical)) {
    canonical.context_commitment = null
  }

  // Validate context_block_proofs (optional)
  if ('context_block_proofs' in obj && obj.context_block_proofs !== undefined) {
    const proofsResult = rebuildContextBlockProofs(obj.context_block_proofs)
    if (!proofsResult.ok) {
      return proofsResult
    }
    if (proofsResult.proofs.length > 0) {
      canonical.context_block_proofs = proofsResult.proofs
    }
  }

  // Validate context_blocks (optional — proof-only for context_sync since the
  // sealing fix; other capsule types have never carried content in practice)
  if ('context_blocks' in obj && obj.context_blocks !== undefined) {
    const blocksResult = rebuildContextBlocks(obj.context_blocks)
    if (!blocksResult.ok) {
      return blocksResult
    }
    if (blocksResult.blocks.length > 0) {
      canonical.context_blocks = blocksResult.blocks
    }
  }

  // Validate context_blocks_sealed (optional — context_sync only; ciphertext of
  // context_blocks[].content, opened downstream via contextSyncSeal.ts).
  if ('context_blocks_sealed' in obj && obj.context_blocks_sealed !== undefined && obj.context_blocks_sealed !== null) {
    if (fromV4Core) {
      if (obj.capsule_type !== 'context_sync') {
        return { ok: false, reason: 'context_blocks_sealed only on context_sync', field: 'context_blocks_sealed' }
      }
      const v4 = rebuildSealedContextV4(obj.context_blocks_sealed)
      if (!v4.ok) return v4
      canonical.context_blocks_sealed = v4.sealed
    } else {
    const sealedResult = rebuildContextBlocksSealed(obj.context_blocks_sealed)
    if (!sealedResult.ok) {
      return sealedResult
    }
    canonical.context_blocks_sealed = sealedResult.envelope
    }
  }

  // Canonical v3 envelope (Phase 2 — version-gated wire) [VII.3, VII.6.1.3].
  // NEW FORMAT ≠ allowlist-strip: the envelope is structurally validated via
  // the preserve-unknown parser and passed through BYTE-FAITHFULLY (original
  // object, original container entries) so signature verification recomputes
  // over exactly what the sender signed. Unknown container entries survive;
  // criticality is enforced downstream in enforcement.ts, not here.
  // A malformed envelope rejects the capsule (fail-closed) rather than being
  // silently stripped — stripping would downgrade v3 capsules to legacy.
  if ('wr_canonical_v3' in obj && obj.wr_canonical_v3 !== undefined && obj.wr_canonical_v3 !== null) {
    const envelopeResult = parseCanonicalEnvelope(obj.wr_canonical_v3)
    if (!envelopeResult.ok) {
      return { ok: false, reason: `Invalid wr_canonical_v3 envelope: ${envelopeResult.reason}`, field: 'wr_canonical_v3' }
    }
    canonical.wr_canonical_v3 = obj.wr_canonical_v3
  }

  return { ok: true, capsule: canonical as unknown as HandshakeCapsuleCanonical }
}

// ── Context Blocks Structural Validation ──

const MAX_CONTEXT_BLOCKS = 64
const MAX_BLOCK_CONTENT_BYTES = 32 * 1024
const BLOCK_ID_PATTERN = /^[a-zA-Z0-9._:/-]{1,256}$/
const BLOCK_HASH_PATTERN = /^[a-f0-9]{64}$/
const BLOCK_TYPE_PATTERN = /^[a-z_]{1,64}$/

function rebuildContextBlocks(raw: unknown): { ok: true; blocks: CanonicalContextBlock[] } | { ok: false; reason: string; field?: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'context_blocks must be an array', field: 'context_blocks' }
  }
  if (raw.length > MAX_CONTEXT_BLOCKS) {
    return { ok: false, reason: `context_blocks exceeds max count (${MAX_CONTEXT_BLOCKS})`, field: 'context_blocks' }
  }

  const blocks: CanonicalContextBlock[] = []

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    const prefix = `context_blocks[${i}]`

    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: `${prefix} must be a plain object`, field: prefix }
    }

    const b = item as Record<string, unknown>

    if (typeof b.block_id !== 'string' || !BLOCK_ID_PATTERN.test(b.block_id)) {
      return { ok: false, reason: `${prefix}.block_id invalid`, field: `${prefix}.block_id` }
    }

    if (typeof b.block_hash !== 'string' || !BLOCK_HASH_PATTERN.test(b.block_hash)) {
      return { ok: false, reason: `${prefix}.block_hash must be 64-char lowercase hex`, field: `${prefix}.block_hash` }
    }

    if (typeof b.type !== 'string' || !BLOCK_TYPE_PATTERN.test(b.type)) {
      return { ok: false, reason: `${prefix}.type invalid`, field: `${prefix}.type` }
    }

    const scopeId = b.scope_id === null || b.scope_id === undefined
      ? null
      : typeof b.scope_id === 'string' ? sanitizeString(b.scope_id) : null

    let content: string | Record<string, unknown> | null
    if (b.content === null || b.content === undefined) {
      // Hash-only proof block — content intentionally omitted (e.g. initiate capsule)
      content = null
    } else if (typeof b.content === 'string') {
      if (Buffer.byteLength(b.content, 'utf-8') > MAX_BLOCK_CONTENT_BYTES) {
        return { ok: false, reason: `${prefix}.content exceeds ${MAX_BLOCK_CONTENT_BYTES} bytes`, field: `${prefix}.content` }
      }
      content = b.content
    } else if (typeof b.content === 'object' && !Array.isArray(b.content)) {
      const serialized = JSON.stringify(b.content)
      if (Buffer.byteLength(serialized, 'utf-8') > MAX_BLOCK_CONTENT_BYTES) {
        return { ok: false, reason: `${prefix}.content exceeds ${MAX_BLOCK_CONTENT_BYTES} bytes`, field: `${prefix}.content` }
      }
      content = b.content as Record<string, unknown>
    } else {
      return { ok: false, reason: `${prefix}.content must be a string, object, or null`, field: `${prefix}.content` }
    }

    blocks.push({
      block_id: sanitizeString(b.block_id),
      block_hash: b.block_hash,
      scope_id: scopeId,
      type: b.type,
      content,
    })
  }

  return { ok: true, blocks }
}

// ── v4 sealed context (design 3.6): {kem: WR-KEM/1 block, nonce, ct}, exact members ──
export interface CanonicalSealedContextV4 {
  readonly kem: { readonly suite: string; readonly rkid: string; readonly epk: string; readonly ct: string }
  readonly nonce: string
  readonly ct: string
}

const B64URL = /^[A-Za-z0-9_-]+$/
const MAX_SEALED_CONTEXT_CT = 64 * 1024

function rebuildSealedContextV4(raw: unknown): { ok: true; sealed: CanonicalSealedContextV4 } | { ok: false; reason: string; field: string } {
  const bad = (field: string, reason = 'malformed') => ({ ok: false as const, reason: `context_blocks_sealed ${reason}`, field })
  const exact = (o: unknown, keys: string[]) =>
    !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join(',') === [...keys].sort().join(',')
  if (!exact(raw, ['kem', 'nonce', 'ct'])) return bad('context_blocks_sealed', 'must be exactly {kem, nonce, ct}')
  const o = raw as Record<string, unknown>
  if (!exact(o.kem, ['suite', 'rkid', 'epk', 'ct'])) return bad('context_blocks_sealed.kem')
  const k = o.kem as Record<string, unknown>
  const str = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max && B64URL.test(v)
  if (typeof k.suite !== 'string' || k.suite.length > 64) return bad('context_blocks_sealed.kem.suite')
  if (!str(k.rkid, 128) || !str(k.epk, 64) || !str(k.ct, 2048)) return bad('context_blocks_sealed.kem')
  if (!str(o.nonce, 32) || !str(o.ct, MAX_SEALED_CONTEXT_CT)) return bad('context_blocks_sealed.ct')
  return {
    ok: true,
    sealed: { kem: { suite: k.suite, rkid: k.rkid as string, epk: k.epk as string, ct: k.ct as string }, nonce: o.nonce as string, ct: o.ct as string },
  }
}

// ── Sealed context_blocks envelope structural validation ──
// Mirrors serviceRpc/sealedServiceRpc.ts's SealedServiceRpcEnvelope shape. Only
// structural/length checks here — AEAD open (and therefore real tamper/replay
// detection) happens downstream in contextSyncSeal.ts, which has the key material.

const MAX_SEALED_ID_LEN = 256
const MAX_SEALED_B64_LEN = 96 * 1024 // generous; whole serialized capsule is already capped at MAX_INPUT_BYTES
const B64_PATTERN = /^[A-Za-z0-9+/]+=*$/

function rebuildContextBlocksSealed(
  raw: unknown,
): { ok: true; envelope: CanonicalSealedContextBlocksEnvelope } | { ok: false; reason: string; field: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'context_blocks_sealed must be a plain object', field: 'context_blocks_sealed' }
  }
  const e = raw as Record<string, unknown>

  if (e.envelope_type !== SEALED_SERVICE_RPC_ENVELOPE_TYPE) {
    return { ok: false, reason: `context_blocks_sealed.envelope_type must be ${SEALED_SERVICE_RPC_ENVELOPE_TYPE}`, field: 'context_blocks_sealed.envelope_type' }
  }
  if (e.schema_version !== SEALED_SERVICE_RPC_SCHEMA_VERSION) {
    return { ok: false, reason: `context_blocks_sealed.schema_version must be ${SEALED_SERVICE_RPC_SCHEMA_VERSION}`, field: 'context_blocks_sealed.schema_version' }
  }

  const stringField = (name: string, maxLen: number, pattern?: RegExp): { ok: true; value: string } | { ok: false; reason: string; field: string } => {
    const v = e[name]
    if (typeof v !== 'string' || v.length === 0 || v.length > maxLen) {
      return { ok: false, reason: `context_blocks_sealed.${name} must be a non-empty string (max ${maxLen})`, field: `context_blocks_sealed.${name}` }
    }
    const clean = sanitizeString(v)
    if (pattern && !pattern.test(clean)) {
      return { ok: false, reason: `context_blocks_sealed.${name} has invalid format`, field: `context_blocks_sealed.${name}` }
    }
    return { ok: true, value: clean }
  }

  const handshakeId = stringField('handshake_id', MAX_SEALED_ID_LEN)
  if (!handshakeId.ok) return handshakeId
  const senderDeviceId = stringField('sender_device_id', MAX_SEALED_ID_LEN)
  if (!senderDeviceId.ok) return senderDeviceId
  const receiverDeviceId = stringField('receiver_device_id', MAX_SEALED_ID_LEN)
  if (!receiverDeviceId.ok) return receiverDeviceId
  const senderEphemeralPub = stringField('sender_ephemeral_x25519_pub_b64', 128, B64_PATTERN)
  if (!senderEphemeralPub.ok) return senderEphemeralPub
  const salt = stringField('salt_b64', 128, B64_PATTERN)
  if (!salt.ok) return salt
  const nonce = stringField('nonce_b64', 128, B64_PATTERN)
  if (!nonce.ok) return nonce
  const ciphertext = stringField('ciphertext_b64', MAX_SEALED_B64_LEN, B64_PATTERN)
  if (!ciphertext.ok) return ciphertext

  return {
    ok: true,
    envelope: {
      envelope_type: SEALED_SERVICE_RPC_ENVELOPE_TYPE,
      schema_version: SEALED_SERVICE_RPC_SCHEMA_VERSION,
      handshake_id: handshakeId.value,
      sender_device_id: senderDeviceId.value,
      receiver_device_id: receiverDeviceId.value,
      sender_ephemeral_x25519_pub_b64: senderEphemeralPub.value,
      salt_b64: salt.value,
      nonce_b64: nonce.value,
      ciphertext_b64: ciphertext.value,
    },
  }
}

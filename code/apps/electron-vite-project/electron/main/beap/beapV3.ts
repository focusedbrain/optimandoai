/**
 * BEAP package v3: qBEAP (sealed to the peer) and pBEAP (public, signed), plus PoAE record v2.
 * Design: crypto-design 3.1, 3.2, 3.10.
 *
 * qBEAP v3 wire:
 *   { header, payload, artefacts, inner, poae?, sig_suite, sig_kid, sig }
 *   header   = { version: 3, encoding: "qBEAP", package_id, created_at, handshake_id, purpose, kem,
 *                size_limits, template_hash, policy_hash }
 *   purpose  = "message" | "sandbox_clone": the one routing fact the relay needs in the clear (its
 *              sandbox-clone entitlement gate); signed and in the AAD.
 *   payload  = { chunks: [{nonce, ct}], ct_sha256: [..], plain_bytes }
 *   artefacts= [{ index, class, mime, plain_bytes, chunks, ct_sha256 }]
 *   inner    = { nonce, ct }
 *   The KEM block is WR-KEM/1 to the peer's pinned KEM set, context "qbeap/3|<hs>|<package_id>".
 *   Keys: "payload", "artefact|<index>", "inner". AAD = canonical(header) ‖ "|c<i>" for payload
 *   chunk i, ‖ "|a<j>.<i>" for chunk i of artefact j, and canonical(header) for inner.
 *
 * Signing (WR-SIG/1, type "wr.beap.qbeap" v3). Large data is never signed directly: the signing
 * body is the package minus `sig` with every `chunks` array removed; the signed `ct_sha256` lists
 * commit to the chunks, and the receiver checks each chunk against its list before decrypting.
 * `sig_suite` and `sig_kid` sit at the top level of the package (inside the signed body).
 *
 * pBEAP v3 wire:
 *   { header, payload: { text, plain_sha256 }, artefacts: [{ index, mime, data, sha256 }],
 *     sig_suite, sig_kid, sig }
 *   header = { version: 3, encoding: "pBEAP", package_id, created_at, signer, template_hash,
 *              policy_hash, processing_events }
 *   The signing body carries payload and artefacts by hash only (text and data removed).
 *
 * PoAE record v2 (type "wr.poae.record" v2): signed object with top-level sig, travelling in the
 * qBEAP `poae` member, so the package signature also covers it.
 *
 * Deviations from the design text (reported):
 *   - sig_suite / sig_kid are top-level package members, not header members (same signed bytes).
 *   - header.purpose added (the relay gate read it from the old cleartext metadata).
 *   - qBEAP carries no plaintext hash in the clear (a hash of a short or guessable message would
 *     let anyone confirm a guess); integrity comes from the AEAD and the signed ciphertext hashes.
 *
 * This module holds no keys: signing and decapsulation are passed in by the caller (desktop main
 * binds them to the handshake key store and the pinned peer keys).
 */
import {
  aeadOpen,
  aeadSeal,
  b64uDecode,
  b64uEncode,
  canonicalJsonBytes,
  concatBytes,
  hybridVerifyBody,
  kemEncapsulate,
  parseStrictJson,
  randomBytes,
  sha256,
  SIG_SUITE,
  utf8,
  WrCryptoError,
  type CanonicalJsonValue,
  type HybridSignatureJson,
  type KemBlockJson,
  type KemKeySchedule,
  type KemPublicKeys,
  type SignerPublicKeys,
} from '@repo/wr-crypto'

export const QBEAP_TYPE = 'wr.beap.qbeap'
export const PBEAP_TYPE = 'wr.beap.pbeap'
export const POAE_TYPE = 'wr.poae.record'
export const BEAP_V3 = 3
export const POAE_V2 = 2

/** Plaintext bytes per AEAD chunk. */
export const CHUNK_BYTES = 256 * 1024
/**
 * Total plaintext (payload + artefacts) per package. base64url adds a third, so the JSON wire stays
 * below the validator's 10 MiB message-package limit (ingestion-core MAX_PAYLOAD_BYTES).
 */
export const MAX_PLAIN_BYTES = 7 * 1024 * 1024
export const MAX_ARTEFACTS = 32
/** Largest wire accepted by the parser (the validator's limit). */
export const MAX_WIRE_BYTES = 10 * 1024 * 1024

export class BeapV3Error extends Error {
  constructor(
    readonly code: 'FORMAT' | 'BINDING' | 'SIGNATURE' | 'DECRYPT' | 'LIMIT',
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'BeapV3Error'
  }
}

/** Signing capability bound to one handshake side. */
export interface BeapSigner {
  /** kid of the local signing set (WR-SIG/1). */
  readonly kid: string
  /** Sign a prepared body that already carries sig_suite and sig_kid. */
  signBody(type: string, version: number, body: Record<string, unknown>): HybridSignatureJson
}

export interface QBeapAttachmentInput {
  /** Artefact class, e.g. "original" or "rendered". */
  readonly class: string
  readonly mime: string
  readonly bytes: Uint8Array
}

export interface BuildQBeapV3Input {
  readonly handshakeId: string
  readonly recipientKem: KemPublicKeys
  readonly signer: BeapSigner
  /** The message capsule (subject, body, …); sealed as canonical JSON. */
  readonly content: Record<string, unknown>
  readonly attachments?: readonly QBeapAttachmentInput[]
  /** Inner envelope (processing events, policy fingerprint, retention); sealed as canonical JSON. */
  readonly inner: Record<string, unknown>
  /** base64url SHA-256 (32 B). */
  readonly templateHash: string
  /** base64url SHA-256 (32 B). */
  readonly policyHash: string
  /** Default "message". */
  readonly purpose?: QBeapPurpose
  /** Attach a sender PoAE record v2 (default true). */
  readonly withPoae?: boolean
  /** Tests only. */
  readonly now?: number
}

export interface QBeapV3Package {
  header: QBeapV3Header
  payload: { chunks: AeadBox[]; ct_sha256: string[]; plain_bytes: number }
  artefacts: QBeapV3Artefact[]
  inner: AeadBox
  poae?: PoaeRecordV2
  sig_suite: string
  sig_kid: string
  sig: HybridSignatureJson
}

export type QBeapPurpose = 'message' | 'sandbox_clone'

export interface QBeapV3Header {
  version: 3
  encoding: 'qBEAP'
  package_id: string
  created_at: number
  handshake_id: string
  purpose: QBeapPurpose
  kem: KemBlockJson
  size_limits: { chunk_bytes: number; max_plain_bytes: number }
  template_hash: string
  policy_hash: string
}

export interface QBeapV3Artefact {
  index: number
  class: string
  mime: string
  plain_bytes: number
  chunks: AeadBox[]
  ct_sha256: string[]
}

interface AeadBox {
  nonce: string
  ct: string
}

export interface PoaeRecordV2 {
  record_id: string
  type: 'sender' | 'receiver'
  handshake_id: string
  package_id: string
  header_sha256: string
  payload_commitment: string
  inner_sha256: string
  generated_at: number
  sig_suite: string
  sig_kid: string
  sig: HybridSignatureJson
}

// ── helpers ────────────────────────────────────────────────────────────────

const enc = (v: unknown): Uint8Array => canonicalJsonBytes(v as CanonicalJsonValue)
const h = (bytes: Uint8Array): string => b64uEncode(sha256(bytes))

export function qbeapKemContext(handshakeId: string, packageId: string): string {
  return `qbeap/3|${handshakeId}|${packageId}`
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function exactKeys(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(o)
  for (const k of required) if (!(k in o)) return false
  for (const k of keys) if (!required.includes(k) && !optional.includes(k)) return false
  return true
}

function fmt(cond: boolean, message: string): asserts cond {
  if (!cond) throw new BeapV3Error('FORMAT', message)
}

function isSafeNat(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isB64u32(v: unknown): v is string {
  try {
    b64uDecode(v, 32)
    return true
  } catch {
    return false
  }
}

function isShortText(v: unknown, max = 200): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max
}

function splitChunks(bytes: Uint8Array): Uint8Array[] {
  if (bytes.length === 0) return [bytes]
  const out: Uint8Array[] = []
  for (let off = 0; off < bytes.length; off += CHUNK_BYTES) out.push(bytes.subarray(off, off + CHUNK_BYTES))
  return out
}

async function sealChunks(key: Uint8Array, aad: Uint8Array, suffix: (i: number) => string, bytes: Uint8Array) {
  const chunks: AeadBox[] = []
  const hashes: string[] = []
  const parts = splitChunks(bytes)
  for (let i = 0; i < parts.length; i++) {
    const box = await aeadSeal(key, parts[i], concatBytes(aad, utf8(suffix(i))))
    chunks.push(box)
    hashes.push(h(b64uDecode(box.ct)))
  }
  return { chunks, ct_sha256: hashes }
}

/** The qBEAP signing body: the package minus `sig`, with every `chunks` array removed. */
export function qbeapSigningBody(pkg: Record<string, unknown>): Record<string, unknown> {
  const { sig: _sig, payload, artefacts, ...rest } = pkg
  const p = isPlainObject(payload) ? payload : {}
  const { chunks: _pc, ...payloadRest } = p
  const arts = Array.isArray(artefacts)
    ? artefacts.map((a) => {
        if (!isPlainObject(a)) return a
        const { chunks: _ac, ...aRest } = a
        return aRest
      })
    : artefacts
  return { ...rest, payload: payloadRest, artefacts: arts }
}

/** The pBEAP signing body: the package minus `sig`, with payload text and artefact data removed. */
export function pbeapSigningBody(pkg: Record<string, unknown>): Record<string, unknown> {
  const { sig: _sig, payload, artefacts, ...rest } = pkg
  const p = isPlainObject(payload) ? payload : {}
  const { text: _t, ...payloadRest } = p
  const arts = Array.isArray(artefacts)
    ? artefacts.map((a) => {
        if (!isPlainObject(a)) return a
        const { data: _d, ...aRest } = a
        return aRest
      })
    : artefacts
  return { ...rest, payload: payloadRest, artefacts: arts }
}

function poaeFields(header: QBeapV3Header, payloadCtHashes: string[], inner: AeadBox) {
  return {
    header_sha256: h(enc(header)),
    payload_commitment: h(enc(payloadCtHashes)),
    inner_sha256: h(enc(inner)),
  }
}

// ── qBEAP build ───────────────────────────────────────────────────────────

export async function buildQBeapV3(input: BuildQBeapV3Input): Promise<QBeapV3Package> {
  const { handshakeId, signer } = input
  if (!isShortText(handshakeId)) throw new BeapV3Error('FORMAT', 'handshake id required')
  if (!isB64u32(input.templateHash) || !isB64u32(input.policyHash)) {
    throw new BeapV3Error('FORMAT', 'template_hash and policy_hash must be base64url SHA-256')
  }
  if (input.purpose !== undefined && input.purpose !== 'message' && input.purpose !== 'sandbox_clone') {
    throw new BeapV3Error('FORMAT', 'purpose')
  }
  const attachments = input.attachments ?? []
  if (attachments.length > MAX_ARTEFACTS) throw new BeapV3Error('LIMIT', `at most ${MAX_ARTEFACTS} attachments`)
  const contentBytes = enc(input.content)
  const innerBytes = enc(input.inner)
  let total = contentBytes.length
  for (const a of attachments) {
    if (!isShortText(a.class, 64) || !isShortText(a.mime, 200) || !(a.bytes instanceof Uint8Array)) {
      throw new BeapV3Error('FORMAT', 'attachment needs class, mime and bytes')
    }
    total += a.bytes.length
  }
  if (total > MAX_PLAIN_BYTES) throw new BeapV3Error('LIMIT', 'package content too large')

  const packageId = b64uEncode(randomBytes(16))
  const { block, schedule } = kemEncapsulate(input.recipientKem, qbeapKemContext(handshakeId, packageId))
  const header: QBeapV3Header = {
    version: 3,
    encoding: 'qBEAP',
    package_id: packageId,
    created_at: input.now ?? Date.now(),
    handshake_id: handshakeId,
    purpose: input.purpose ?? 'message',
    kem: block,
    size_limits: { chunk_bytes: CHUNK_BYTES, max_plain_bytes: MAX_PLAIN_BYTES },
    template_hash: input.templateHash,
    policy_hash: input.policyHash,
  }
  const aad = enc(header)
  const payloadSealed = await sealChunks(schedule.key('payload'), aad, (i) => `|c${i}`, contentBytes)
  const artefacts: QBeapV3Artefact[] = []
  for (let j = 0; j < attachments.length; j++) {
    const a = attachments[j]
    const s = await sealChunks(schedule.key(`artefact|${j}`), aad, (i) => `|a${j}.${i}`, a.bytes)
    artefacts.push({ index: j, class: a.class, mime: a.mime, plain_bytes: a.bytes.length, chunks: s.chunks, ct_sha256: s.ct_sha256 })
  }
  const inner = await aeadSeal(schedule.key('inner'), innerBytes, aad)

  const pkg: Record<string, unknown> = {
    header,
    payload: { chunks: payloadSealed.chunks, ct_sha256: payloadSealed.ct_sha256, plain_bytes: contentBytes.length },
    artefacts,
    inner,
  }
  if (input.withPoae ?? true) {
    pkg.poae = buildPoaeRecordV2(signer, {
      type: 'sender',
      handshake_id: handshakeId,
      package_id: packageId,
      ...poaeFields(header, payloadSealed.ct_sha256, inner),
      generated_at: header.created_at,
    })
  }
  pkg.sig_suite = SIG_SUITE
  pkg.sig_kid = signer.kid
  const sig = signer.signBody(QBEAP_TYPE, BEAP_V3, qbeapSigningBody(pkg))
  return { ...pkg, sig } as unknown as QBeapV3Package
}

// ── PoAE record v2 ────────────────────────────────────────────────────────

export function buildPoaeRecordV2(
  signer: BeapSigner,
  fields: Omit<PoaeRecordV2, 'record_id' | 'sig_suite' | 'sig_kid' | 'sig'>,
): PoaeRecordV2 {
  const body = { record_id: b64uEncode(randomBytes(16)), ...fields, sig_suite: SIG_SUITE, sig_kid: signer.kid }
  return { ...body, sig: signer.signBody(POAE_TYPE, POAE_V2, body) }
}

const POAE_KEYS = [
  'record_id', 'type', 'handshake_id', 'package_id', 'header_sha256', 'payload_commitment',
  'inner_sha256', 'generated_at', 'sig_suite', 'sig_kid', 'sig',
] as const

/** Verify a PoAE record v2 against the pinned signer. Throws BeapV3Error. */
export function verifyPoaeRecordV2(record: unknown, signerKeys: SignerPublicKeys, expectedKid: string): PoaeRecordV2 {
  fmt(isPlainObject(record) && exactKeys(record, POAE_KEYS), 'PoAE record members')
  const r = record as Record<string, unknown>
  fmt(r.type === 'sender' || r.type === 'receiver', 'PoAE type')
  fmt(isShortText(r.record_id, 64) && isShortText(r.handshake_id) && isShortText(r.package_id, 64), 'PoAE ids')
  fmt(isB64u32(r.header_sha256) && isB64u32(r.payload_commitment) && isB64u32(r.inner_sha256), 'PoAE hashes')
  fmt(isSafeNat(r.generated_at), 'PoAE time')
  const { sig, ...body } = r
  try {
    hybridVerifyBody(POAE_TYPE, POAE_V2, body, sig, signerKeys, expectedKid)
  } catch {
    throw new BeapV3Error('SIGNATURE', 'PoAE record signature')
  }
  return record as unknown as PoaeRecordV2
}

// ── qBEAP open ────────────────────────────────────────────────────────────

export interface OpenQBeapV3Binding {
  /** The handshake the package was received on (from the transport or the local lookup). */
  readonly handshakeId: string
  /** Pinned peer signer for this handshake. */
  readonly peerSigKid: string
  readonly peerSigKeys: SignerPublicKeys
  /** Decapsulate with this side's KEM set of the handshake. */
  readonly decapsulate: (block: unknown, context: string) => KemKeySchedule
}

export interface OpenedQBeapV3 {
  readonly header: QBeapV3Header
  readonly content: unknown
  readonly attachments: ReadonlyArray<{ index: number; class: string; mime: string; bytes: Uint8Array }>
  readonly inner: unknown
  readonly poae: PoaeRecordV2 | null
}

const HEADER_KEYS = [
  'version', 'encoding', 'package_id', 'created_at', 'handshake_id', 'purpose', 'kem', 'size_limits',
  'template_hash', 'policy_hash',
] as const

function checkBoxes(chunks: unknown, hashes: unknown, maxChunks: number, what: string): asserts chunks is AeadBox[] {
  fmt(Array.isArray(chunks) && Array.isArray(hashes), `${what} chunk lists`)
  fmt(chunks.length >= 1 && chunks.length <= maxChunks && chunks.length === hashes.length, `${what} chunk count`)
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    fmt(isPlainObject(c) && exactKeys(c, ['nonce', 'ct']), `${what} chunk members`)
    fmt(isB64u32(hashes[i]), `${what} chunk hash`)
  }
}

async function openChunks(
  key: Uint8Array,
  aad: Uint8Array,
  suffix: (i: number) => string,
  chunks: AeadBox[],
  hashes: string[],
  plainBytes: number,
  what: string,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let got = 0
  for (let i = 0; i < chunks.length; i++) {
    let ct: Uint8Array
    try {
      ct = b64uDecode(chunks[i].ct)
    } catch {
      throw new BeapV3Error('FORMAT', `${what} chunk encoding`)
    }
    if (h(ct) !== hashes[i]) throw new BeapV3Error('SIGNATURE', `${what} chunk ${i} does not match its signed hash`)
    let pt: Uint8Array
    try {
      pt = await aeadOpen(key, chunks[i], concatBytes(aad, utf8(suffix(i))))
    } catch {
      throw new BeapV3Error('DECRYPT', `${what} chunk ${i}`)
    }
    got += pt.length
    if (got > plainBytes) throw new BeapV3Error('FORMAT', `${what} longer than declared`)
    parts.push(pt)
  }
  if (got !== plainBytes) throw new BeapV3Error('FORMAT', `${what} length mismatch`)
  return concatBytes(...parts)
}

function parseJsonBytes(bytes: Uint8Array, what: string): unknown {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new BeapV3Error('FORMAT', `${what} is not UTF-8`)
  }
  try {
    return parseStrictJson(text, { maxBytes: MAX_PLAIN_BYTES })
  } catch {
    throw new BeapV3Error('FORMAT', `${what} is not strict JSON`)
  }
}

/** Parse a received wire. Strings go through the strict (duplicate-rejecting) parser. */
export function parseBeapV3Wire(raw: unknown): Record<string, unknown> {
  let v: unknown = raw
  if (typeof raw === 'string') {
    try {
      v = parseStrictJson(raw, { maxBytes: MAX_WIRE_BYTES })
    } catch (e) {
      throw new BeapV3Error('FORMAT', e instanceof WrCryptoError ? e.message : 'invalid JSON')
    }
  }
  if (!isPlainObject(v)) throw new BeapV3Error('FORMAT', 'package must be an object')
  return v
}

/**
 * Verify and open a qBEAP v3 package received on `binding.handshakeId`.
 * Order: structure → binding → package signature (pinned peer kid) → PoAE → decapsulate → per-chunk
 * hash check → decrypt. Any failure throws BeapV3Error; nothing is returned partially.
 */
export async function openQBeapV3(raw: unknown, binding: OpenQBeapV3Binding): Promise<OpenedQBeapV3> {
  const pkg = parseBeapV3Wire(raw)
  fmt(exactKeys(pkg, ['header', 'payload', 'artefacts', 'inner', 'sig_suite', 'sig_kid', 'sig'], ['poae']), 'package members')
  const header = pkg.header
  fmt(isPlainObject(header) && exactKeys(header, HEADER_KEYS), 'header members')
  fmt(header.version === 3 && header.encoding === 'qBEAP', 'not a qBEAP v3 package')
  fmt(isShortText(header.package_id, 64) && isSafeNat(header.created_at), 'header ids')
  fmt(header.purpose === 'message' || header.purpose === 'sandbox_clone', 'header purpose')
  fmt(isB64u32(header.template_hash) && isB64u32(header.policy_hash), 'header hashes')
  const limits = header.size_limits
  fmt(isPlainObject(limits) && exactKeys(limits, ['chunk_bytes', 'max_plain_bytes']), 'size_limits members')
  fmt(limits.chunk_bytes === CHUNK_BYTES && limits.max_plain_bytes === MAX_PLAIN_BYTES, 'size_limits values')
  if (header.handshake_id !== binding.handshakeId) throw new BeapV3Error('BINDING', 'package is for another handshake')
  if (pkg.sig_kid !== binding.peerSigKid) throw new BeapV3Error('BINDING', 'package signer is not the pinned peer key')

  const payload = pkg.payload
  fmt(isPlainObject(payload) && exactKeys(payload, ['chunks', 'ct_sha256', 'plain_bytes']), 'payload members')
  const maxChunks = Math.ceil(MAX_PLAIN_BYTES / CHUNK_BYTES) + 1
  checkBoxes(payload.chunks, payload.ct_sha256, maxChunks, 'payload')
  fmt(isSafeNat(payload.plain_bytes) && payload.plain_bytes <= MAX_PLAIN_BYTES, 'payload size')
  const artefacts = pkg.artefacts
  fmt(Array.isArray(artefacts) && artefacts.length <= MAX_ARTEFACTS, 'artefacts list')
  let total = payload.plain_bytes as number
  artefacts.forEach((a, j) => {
    fmt(isPlainObject(a) && exactKeys(a, ['index', 'class', 'mime', 'plain_bytes', 'chunks', 'ct_sha256']), 'artefact members')
    fmt(a.index === j && isShortText(a.class, 64) && isShortText(a.mime, 200) && isSafeNat(a.plain_bytes), 'artefact fields')
    checkBoxes(a.chunks, a.ct_sha256, maxChunks, `artefact ${j}`)
    total += a.plain_bytes as number
  })
  fmt(total <= MAX_PLAIN_BYTES, 'package content too large')
  fmt(isPlainObject(pkg.inner) && exactKeys(pkg.inner, ['nonce', 'ct']), 'inner members')

  try {
    hybridVerifyBody(QBEAP_TYPE, BEAP_V3, qbeapSigningBody(pkg), pkg.sig, binding.peerSigKeys, binding.peerSigKid)
  } catch {
    throw new BeapV3Error('SIGNATURE', 'package signature')
  }

  let poae: PoaeRecordV2 | null = null
  if ('poae' in pkg) {
    poae = verifyPoaeRecordV2(pkg.poae, binding.peerSigKeys, binding.peerSigKid)
    const expect = poaeFields(header as unknown as QBeapV3Header, payload.ct_sha256 as string[], pkg.inner as unknown as AeadBox)
    const ok =
      poae.type === 'sender' &&
      poae.handshake_id === header.handshake_id &&
      poae.package_id === header.package_id &&
      poae.header_sha256 === expect.header_sha256 &&
      poae.payload_commitment === expect.payload_commitment &&
      poae.inner_sha256 === expect.inner_sha256
    if (!ok) throw new BeapV3Error('SIGNATURE', 'PoAE record does not describe this package')
  }

  let schedule: KemKeySchedule
  try {
    schedule = binding.decapsulate(header.kem, qbeapKemContext(binding.handshakeId, header.package_id as string))
  } catch {
    throw new BeapV3Error('DECRYPT', 'KEM block')
  }
  const aad = enc(header)
  const contentBytes = await openChunks(
    schedule.key('payload'), aad, (i) => `|c${i}`,
    payload.chunks as AeadBox[], payload.ct_sha256 as string[], payload.plain_bytes as number, 'payload',
  )
  const opened: Array<{ index: number; class: string; mime: string; bytes: Uint8Array }> = []
  for (let j = 0; j < artefacts.length; j++) {
    const a = artefacts[j] as Record<string, unknown>
    const bytes = await openChunks(
      schedule.key(`artefact|${j}`), aad, (i) => `|a${j}.${i}`,
      a.chunks as AeadBox[], a.ct_sha256 as string[], a.plain_bytes as number, `artefact ${j}`,
    )
    opened.push({ index: j, class: a.class as string, mime: a.mime as string, bytes })
  }
  let innerBytes: Uint8Array
  try {
    innerBytes = await aeadOpen(schedule.key('inner'), pkg.inner, aad)
  } catch {
    throw new BeapV3Error('DECRYPT', 'inner envelope')
  }
  return {
    header: header as unknown as QBeapV3Header,
    content: parseJsonBytes(contentBytes, 'payload'),
    attachments: opened,
    inner: parseJsonBytes(innerBytes, 'inner envelope'),
    poae,
  }
}

// ── pBEAP ─────────────────────────────────────────────────────────────────

export type PBeapSigner =
  | { kind: 'handshake'; handshake_id: string }
  | { kind: 'publisher'; publisher_part: string; delegation_kid: string }

export interface BuildPBeapV3Input {
  readonly signer: BeapSigner
  readonly signerRef: PBeapSigner
  readonly text: string
  readonly attachments?: ReadonlyArray<{ mime: string; bytes: Uint8Array }>
  readonly templateHash: string
  readonly policyHash: string
  readonly processingEvents: CanonicalJsonValue
  readonly now?: number
}

export interface PBeapV3Package {
  header: {
    version: 3
    encoding: 'pBEAP'
    package_id: string
    created_at: number
    signer: PBeapSigner
    template_hash: string
    policy_hash: string
    processing_events: CanonicalJsonValue
  }
  payload: { text: string; plain_sha256: string }
  artefacts: Array<{ index: number; mime: string; data: string; sha256: string }>
  sig_suite: string
  sig_kid: string
  sig: HybridSignatureJson
}

export function buildPBeapV3(input: BuildPBeapV3Input): PBeapV3Package {
  if (typeof input.text !== 'string') throw new BeapV3Error('FORMAT', 'text required')
  if (!isB64u32(input.templateHash) || !isB64u32(input.policyHash)) {
    throw new BeapV3Error('FORMAT', 'template_hash and policy_hash must be base64url SHA-256')
  }
  const atts = input.attachments ?? []
  if (atts.length > MAX_ARTEFACTS) throw new BeapV3Error('LIMIT', `at most ${MAX_ARTEFACTS} attachments`)
  const textBytes = utf8(input.text)
  let total = textBytes.length
  for (const a of atts) total += a.bytes.length
  if (total > MAX_PLAIN_BYTES) throw new BeapV3Error('LIMIT', 'package content too large')
  const pkg: Record<string, unknown> = {
    header: {
      version: 3,
      encoding: 'pBEAP',
      package_id: b64uEncode(randomBytes(16)),
      created_at: input.now ?? Date.now(),
      signer: input.signerRef,
      template_hash: input.templateHash,
      policy_hash: input.policyHash,
      processing_events: input.processingEvents,
    },
    payload: { text: input.text, plain_sha256: h(textBytes) },
    artefacts: atts.map((a, index) => {
      if (!isShortText(a.mime, 200) || !(a.bytes instanceof Uint8Array)) throw new BeapV3Error('FORMAT', 'attachment needs mime and bytes')
      return { index, mime: a.mime, data: b64uEncode(a.bytes), sha256: h(a.bytes) }
    }),
    sig_suite: SIG_SUITE,
    sig_kid: input.signer.kid,
  }
  const sig = input.signer.signBody(PBEAP_TYPE, BEAP_V3, pbeapSigningBody(pkg))
  return { ...pkg, sig } as unknown as PBeapV3Package
}

export interface VerifiedPBeapV3 {
  readonly header: PBeapV3Package['header']
  readonly text: string
  readonly attachments: ReadonlyArray<{ index: number; mime: string; bytes: Uint8Array }>
}

/**
 * Verify a pBEAP v3 package. `resolveSigner` maps the header's signer reference to the expected
 * key set (pinned handshake key, or the WRC chain); it returns null when nothing resolves, and the
 * caller then shows the message as unverified. The key is never taken from the package.
 */
export function verifyPBeapV3(
  raw: unknown,
  resolveSigner: (ref: PBeapSigner) => { kid: string; keys: SignerPublicKeys } | null,
): VerifiedPBeapV3 {
  const pkg = parseBeapV3Wire(raw)
  fmt(exactKeys(pkg, ['header', 'payload', 'artefacts', 'sig_suite', 'sig_kid', 'sig']), 'package members')
  const header = pkg.header
  fmt(
    isPlainObject(header) &&
      exactKeys(header, ['version', 'encoding', 'package_id', 'created_at', 'signer', 'template_hash', 'policy_hash', 'processing_events']),
    'header members',
  )
  fmt(header.version === 3 && header.encoding === 'pBEAP', 'not a pBEAP v3 package')
  fmt(isShortText(header.package_id, 64) && isSafeNat(header.created_at), 'header ids')
  fmt(isB64u32(header.template_hash) && isB64u32(header.policy_hash), 'header hashes')
  const s = header.signer
  fmt(
    isPlainObject(s) &&
      ((s.kind === 'handshake' && exactKeys(s, ['kind', 'handshake_id']) && isShortText(s.handshake_id)) ||
        (s.kind === 'publisher' && exactKeys(s, ['kind', 'publisher_part', 'delegation_kid']) &&
          isShortText(s.publisher_part) && isShortText(s.delegation_kid, 64))),
    'signer reference',
  )
  const payload = pkg.payload
  fmt(isPlainObject(payload) && exactKeys(payload, ['text', 'plain_sha256']) && typeof payload.text === 'string', 'payload members')
  const textBytes = utf8(payload.text as string)
  if (h(textBytes) !== payload.plain_sha256) throw new BeapV3Error('SIGNATURE', 'payload does not match its signed hash')
  const artefacts = pkg.artefacts
  fmt(Array.isArray(artefacts) && artefacts.length <= MAX_ARTEFACTS, 'artefacts list')
  let total = textBytes.length
  const opened = artefacts.map((a, j) => {
    fmt(isPlainObject(a) && exactKeys(a, ['index', 'mime', 'data', 'sha256']) && a.index === j && isShortText(a.mime, 200), 'artefact members')
    let bytes: Uint8Array
    try {
      bytes = b64uDecode(a.data)
    } catch {
      throw new BeapV3Error('FORMAT', 'artefact encoding')
    }
    if (h(bytes) !== a.sha256) throw new BeapV3Error('SIGNATURE', `artefact ${j} does not match its signed hash`)
    total += bytes.length
    return { index: j, mime: a.mime as string, bytes }
  })
  fmt(total <= MAX_PLAIN_BYTES, 'package content too large')
  const expected = resolveSigner(s as unknown as PBeapSigner)
  if (!expected) throw new BeapV3Error('BINDING', 'signer does not resolve to a known key')
  if (pkg.sig_kid !== expected.kid) throw new BeapV3Error('BINDING', 'package signer is not the expected key')
  try {
    hybridVerifyBody(PBEAP_TYPE, BEAP_V3, pbeapSigningBody(pkg), pkg.sig, expected.keys, expected.kid)
  } catch {
    throw new BeapV3Error('SIGNATURE', 'package signature')
  }
  return { header: header as unknown as PBeapV3Package['header'], text: payload.text as string, attachments: opened }
}

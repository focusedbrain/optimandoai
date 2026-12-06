/**
 * BEAP v3 receive (crypto-design section 6, step 10): verify and open a v3 package that arrived on a
 * handshake, and turn it into what the inbox stores. No inbox row is written here; the caller
 * (email/beapEmailIngestion.ts) seals and stores the result, or quarantines on failure.
 *
 * Order (every failure is final for this package and is reported with a reason):
 *   1. structure, transport members (relay wrapper) checked and removed
 *   2. the package names the handshake it arrived on; the handshake is ACTIVE
 *   3. qBEAP: signature against the pinned peer key, ciphertext hashes, KEM with this side's keys,
 *      decrypt, PoAE (all in openQBeapV3); then the inner envelope is enforced
 *      pBEAP: signature against the pinned peer key of the handshake signer (verified_counterparty);
 *      an invalid signature is a reject, never a downgrade
 *   4. the depackaged JSON for the inbox: the sealed inner envelope is authoritative for
 *      processing_events / retention / inbox_response_path (the content cannot override them)
 *
 * Content and key material are never logged.
 */
import { checkBeapV3Structure, isBeapV3Package, beapV3HandshakeId, stripBeapV3TransportMembers } from '@repo/ingestion-core'
import { b64uEncode, decodeSignerPublicKeys, sha256 } from '@repo/wr-crypto'
import { diagnoseHandshakeInactive } from '../handshake/enforcement'
import { kemDecapsulateForHandshake } from '../handshake/hybridKeyStore'
import { getHandshakePins } from '../handshake/peerKeyPins'
import { BeapV3Error, openQBeapV3, parseBeapV3Wire, verifyPBeapV3 } from './beapV3'

export type BeapV3TrustVerdict = 'verified_counterparty'

export interface ReceivedV3Attachment {
  index: number
  class: string
  mime: string
  filename: string
  content_id: string | null
  bytes: Uint8Array
  sha256: string
}

export interface ReceivedBeapV3 {
  encoding: 'qBEAP' | 'pBEAP'
  packageId: string
  purpose: 'message' | 'sandbox_clone'
  signerKid: string
  trust: BeapV3TrustVerdict
  /** JSON stored as depackaged_json (what the inbox UI renders). */
  depackagedJson: string
  subject: string
  bodyText: string
  /** Stored as inbox attachments (qBEAP class "original", all pBEAP artefacts). */
  attachments: ReceivedV3Attachment[]
  inboxResponsePath: Record<string, unknown> | null
  poaeVerified: boolean
}

export type ReceiveBeapV3Result =
  | { ok: true; received: ReceivedBeapV3 }
  /** Every failure here is permanent for this package: quarantine it, acknowledge the relay. */
  | { ok: false; code: string; reason: string }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const hashB64u = (b: Uint8Array) => b64uEncode(sha256(b))
const fail = (code: string, reason: string): ReceiveBeapV3Result => ({ ok: false, code, reason })

/** True when the raw wire claims to be BEAP v3 (cheap pre-check before the full receive). */
export function looksLikeBeapV3(packageJson: string): boolean {
  try {
    return isBeapV3Package(JSON.parse(packageJson))
  } catch {
    return false
  }
}

const VALID_CLASSES = new Set(['semantic', 'actuating'])

/**
 * The inner envelope must be present and well-formed: it decides what may be done with the content.
 * Shape (sender: extension prepareComposeParams / composeAndSend):
 *   { schema_version: 1, processing_events: {declarations:[{class,…}], …} | null,
 *     retention_declarations: {semantic, actuating}, inbox_response_path? }
 */
export function checkInnerEnvelope(inner: unknown): string | null {
  if (!isObj(inner)) return 'inner envelope missing'
  if (inner.schema_version !== 1) return 'inner envelope schema_version'
  if (!('processing_events' in inner)) return 'inner envelope processing_events missing'
  const pe = inner.processing_events
  if (pe !== null) {
    if (!isObj(pe) || !Array.isArray(pe.declarations)) return 'inner envelope processing_events shape'
    const seen = new Set<string>()
    for (const d of pe.declarations) {
      if (!isObj(d) || typeof d.class !== 'string' || !VALID_CLASSES.has(d.class)) return 'processing event class'
      if (seen.has(d.class)) return 'duplicate processing event class'
      seen.add(d.class)
    }
  }
  const rd = inner.retention_declarations
  if (!isObj(rd) || typeof rd.semantic !== 'string' || typeof rd.actuating !== 'string') {
    return 'inner envelope retention_declarations'
  }
  if ('inbox_response_path' in inner && inner.inbox_response_path !== undefined && !isObj(inner.inbox_response_path)) {
    return 'inner envelope inbox_response_path'
  }
  return null
}

/** Keys the sealed inner envelope owns; a value under the same key in the content is dropped. */
const INNER_OWNED = ['processing_events', 'retention_declarations', 'inbox_response_path'] as const

function filenameFor(index: number, cls: string, mime: string, map: Record<string, unknown> | undefined): string {
  const name = map && typeof map.filename === 'string' && map.filename.trim() ? map.filename.trim() : ''
  if (name) return name.slice(0, 500)
  const ext = mime.split('/')[1]?.replace(/[^a-z0-9.+-]/gi, '').slice(0, 10)
  return `${cls === 'rendered' ? 'page' : 'attachment'}-${index}${ext ? `.${ext}` : ''}`
}

/**
 * Verify and open a v3 package received on `handshakeId`. `raw` is the wire as received (the relay
 * wrapper members, if any, are checked and removed here).
 */
export async function receiveBeapV3(db: any, raw: string, handshakeId: string): Promise<ReceiveBeapV3Result> {
  let wire: Record<string, unknown>
  try {
    wire = parseBeapV3Wire(raw)
  } catch (e) {
    return fail('BEAP_V3_FORMAT', e instanceof Error ? e.message : 'invalid package')
  }
  const shape = checkBeapV3Structure(wire)
  if (shape) return fail('BEAP_V3_FORMAT', shape)
  const pkgHs = beapV3HandshakeId(wire)
  if (!pkgHs) return fail('BEAP_V3_NO_HANDSHAKE', 'package names no handshake')
  if (pkgHs !== handshakeId) return fail('BEAP_V3_BINDING', 'package is for another handshake')
  const pkg = stripBeapV3TransportMembers(wire)

  const active = diagnoseHandshakeInactive(db, handshakeId, new Date())
  if (!active.active) return fail('HANDSHAKE_INACTIVE', active.reason)
  const pins = getHandshakePins(db, handshakeId)
  if (pins?.local_sig_kid && pkg.sig_kid === pins.local_sig_kid) {
    return fail('BEAP_V3_OWN_PACKAGE', 'package was sent by this side (echo)')
  }
  if (!pins?.peer_sig_kid || !pins.peer_sig_keys) return fail('PEER_KEYS_NOT_PINNED', 'peer signing key not pinned')
  let peerSigKeys
  try {
    peerSigKeys = decodeSignerPublicKeys(pins.peer_sig_keys)
  } catch {
    return fail('PEER_KEYS_NOT_PINNED', 'pinned peer signing key unreadable')
  }
  const header = pkg.header as Record<string, unknown>

  try {
    if (header.encoding === 'qBEAP') {
      const opened = await openQBeapV3(pkg, {
        handshakeId,
        peerSigKid: pins.peer_sig_kid,
        peerSigKeys,
        decapsulate: (block, context) => kemDecapsulateForHandshake(db, handshakeId, block, context),
      })
      const innerErr = checkInnerEnvelope(opened.inner)
      if (innerErr) return fail('BEAP_V3_INNER', innerErr)
      if (!isObj(opened.content)) return fail('BEAP_V3_FORMAT', 'content must be an object')
      const inner = opened.inner as Record<string, unknown>
      const content: Record<string, unknown> = { ...opened.content }
      for (const k of INNER_OWNED) delete content[k]
      const irp = isObj(inner.inbox_response_path) ? inner.inbox_response_path : null

      const artefactMap = new Map<number, Record<string, unknown>>()
      if (Array.isArray(opened.content.artefacts)) {
        for (const a of opened.content.artefacts) {
          if (isObj(a) && typeof a.index === 'number') artefactMap.set(a.index, a)
        }
      }
      const attachments: ReceivedV3Attachment[] = opened.attachments
        .filter((a) => a.class === 'original')
        .map((a) => {
          const m = artefactMap.get(a.index)
          return {
            index: a.index,
            class: a.class,
            mime: a.mime,
            filename: filenameFor(a.index, a.class, a.mime, m),
            content_id: m && typeof m.attachmentId === 'string' ? m.attachmentId : null,
            bytes: a.bytes,
            sha256: hashB64u(a.bytes),
          }
        })

      const depackaged = {
        ...content,
        processing_events: inner.processing_events ?? null,
        retention_declarations: inner.retention_declarations,
        ...(irp ? { inbox_response_path: irp } : {}),
        // Att-2: the row seal covers the stored attachments through their hashes.
        received_artefacts: opened.attachments.map((a) => ({
          index: a.index,
          class: a.class,
          mime: a.mime,
          bytes: a.bytes.length,
          sha256: hashB64u(a.bytes),
        })),
      }
      const subject = typeof content.subject === 'string' ? content.subject : ''
      const body =
        (typeof content.body === 'string' && content.body.trim()) ||
        (typeof content.transport_plaintext === 'string' ? content.transport_plaintext : '')
      return {
        ok: true,
        received: {
          encoding: 'qBEAP',
          packageId: String(header.package_id),
          purpose: header.purpose === 'sandbox_clone' ? 'sandbox_clone' : 'message',
          signerKid: pins.peer_sig_kid,
          trust: 'verified_counterparty',
          depackagedJson: JSON.stringify(depackaged),
          subject,
          bodyText: body,
          attachments,
          inboxResponsePath: irp,
          poaeVerified: opened.poae !== null,
        },
      }
    }

    // pBEAP: only the handshake signer resolves here (publisher chain: step 13).
    const v = verifyPBeapV3(pkg, (ref) =>
      ref.kind === 'handshake' && ref.handshake_id === handshakeId ? { kid: pins.peer_sig_kid!, keys: peerSigKeys } : null,
    )
    let publicPayload: Record<string, unknown>
    try {
      const parsed = JSON.parse(v.text) as unknown
      publicPayload = isObj(parsed) ? parsed : { body: v.text }
    } catch {
      publicPayload = { body: v.text }
    }
    for (const k of INNER_OWNED) delete publicPayload[k]
    const atts: ReceivedV3Attachment[] = v.attachments.map((a) => ({
      index: a.index,
      class: 'original',
      mime: a.mime,
      filename: filenameFor(a.index, 'original', a.mime, undefined),
      content_id: null,
      bytes: a.bytes,
      sha256: hashB64u(a.bytes),
    }))
    const depackaged = {
      ...publicPayload,
      processing_events: v.header.processing_events ?? null,
      received_artefacts: atts.map((a) => ({ index: a.index, class: a.class, mime: a.mime, bytes: a.bytes.length, sha256: a.sha256 })),
    }
    const subject = typeof publicPayload.subject === 'string' ? publicPayload.subject : ''
    const body =
      (typeof publicPayload.body === 'string' && publicPayload.body) ||
      (typeof publicPayload.transport_plaintext === 'string' ? publicPayload.transport_plaintext : '') ||
      (typeof publicPayload.text === 'string' ? publicPayload.text : '')
    return {
      ok: true,
      received: {
        encoding: 'pBEAP',
        packageId: String(v.header.package_id),
        purpose: 'message',
        signerKid: pins.peer_sig_kid,
        trust: 'verified_counterparty',
        depackagedJson: JSON.stringify(depackaged),
        subject,
        bodyText: body,
        attachments: atts,
        inboxResponsePath: null,
        poaeVerified: false,
      },
    }
  } catch (e) {
    if (e instanceof BeapV3Error) return fail(`BEAP_V3_${e.code}`, e.message)
    return fail('BEAP_V3_OPEN_FAILED', e instanceof Error ? e.message : 'open failed')
  }
}

/** Wrapper facts for depackaged_metadata (sealed with the row). */
export function beapV3RowMetadata(r: ReceivedBeapV3, source: string, now: string): Record<string, unknown> {
  return {
    // Same format strings as the old receive path, so inbox readers (redirect, clone, eligibility)
    // treat the row the same way; `beap_version` marks the v3 receive.
    format: r.encoding === 'qBEAP' ? 'beap_qbeap_decrypted' : 'beap_message_main_process',
    beap_version: 3,
    encoding: r.encoding,
    package_id: r.packageId,
    purpose: r.purpose,
    source,
    opened_at: now,
    signature_verified: true,
    signer_kid: r.signerKid,
    trust: r.trust,
    poae_verified: r.poaeVerified,
  }
}

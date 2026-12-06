/**
 * beap.composeAndSend (design 3.1, 3.2, 4.4; step 9): main builds, seals, signs and delivers a
 * BEAP v3 package. Renderers and the extension send content, never key material, and never a
 * finished package: nothing outside main signs or seals with a handshake key.
 *
 *   - qBEAP: sealed to the peer's pinned KEM set, signed with this side's handshake signing set,
 *     sender PoAE v2 attached.
 *   - pBEAP: signed with this side's handshake signing set (signer kind "handshake"); publisher
 *     signing arrives with the WRC keys (step 13).
 *
 * Delivery: "p2p" (outbound queue → relay), "email" (`.beap` attachment through the connected
 * account) or "download" (the package JSON is returned to the caller to save).
 *
 * Fail closed: a missing local key set or an unpinned peer is an error and nothing is sent.
 * Content is never logged.
 */
import { b64uDecode, b64uEncode, canonicalJsonBytes, decodeKemPublicKeys, sha256, utf8 } from '@repo/wr-crypto'
import type { CanonicalJsonValue } from '@repo/wr-crypto'
import { getHandshakeRecord } from '../handshake/db'
import { diagnoseHandshakeInactive } from '../handshake/enforcement'
import { getHandshakeHybridPublicKeys, signBodyForHandshake } from '../handshake/hybridKeyStore'
import { getHandshakePins } from '../handshake/peerKeyPins'
import { sendBeapPackageViaEmail } from '../handshake/emailTransport'
import { USER_PACKAGE_BUILDER_SEND_SOURCE } from '../email/mergeExtensionDepackaged'
import { assertSandboxDataEgressAllowed, isEffectiveSandboxNode } from '../sandbox/sandboxOutboundPolicy'
import { BeapV3Error, buildPBeapV3, buildQBeapV3, MAX_WIRE_BYTES, type BeapSigner } from './beapV3'

export type ComposeDelivery =
  | { method: 'p2p' }
  | { method: 'email'; to?: string; subject?: string; bodyText?: string; fromAccountId?: string }
  | { method: 'download' }

export interface ComposeAttachment {
  /** qBEAP artefact class ("original", "rendered"); ignored for pBEAP. */
  class?: string
  mime: string
  /** base64 or base64url bytes. */
  data_b64: string
}

export interface ComposeAndSendParams {
  encoding: 'qBEAP' | 'pBEAP'
  handshakeId: string
  /** qBEAP: the message capsule (subject, body, attachment manifest, …), sealed. */
  content?: Record<string, unknown>
  /** pBEAP: the public text. */
  publicText?: string
  attachments?: ComposeAttachment[]
  /** qBEAP inner envelope (processing events, inbox response path, retention), sealed. */
  inner?: Record<string, unknown>
  /** pBEAP processing events (public). */
  processingEvents?: unknown
  /** Sender policy object; its canonical hash goes into the header. */
  policy?: Record<string, unknown>
  /** qBEAP only. */
  purpose?: 'message' | 'sandbox_clone'
  delivery: ComposeDelivery
  /** Must be the user Send action. */
  sendSource?: string
  _beapMsgId?: string
}

export interface ComposeAndSendResult {
  success: boolean
  error?: string
  code?: string
  encoding?: 'qBEAP' | 'pBEAP'
  package_id?: string
  filename?: string
  delivery?: ComposeDelivery['method']
  /** download only. */
  packageJson?: string
  /** p2p transport outcome fields (delivered, queued, coordinationRelayDelivery, …). */
  [k: string]: unknown
}

export interface ComposeDeps {
  deliverP2P(db: any, handshakeId: string, targetEndpoint: string, pkg: object, msgId: string): Promise<Record<string, unknown> & { success: boolean }>
  canSend?(handshakeId: string): Promise<{ allowed: boolean; reasonCode?: string; userMessage?: string }>
}

export const BEAP_TEMPLATE_ID = { template: 'beap-default', version: 3 } as const

/** Inner envelope when the caller sends none: no processing offered, nothing retained (receiver enforces the shape). */
export const DEFAULT_INNER = {
  schema_version: 1,
  processing_events: null,
  retention_declarations: { semantic: 'NONE', actuating: 'NONE' },
} as const

const fail = (code: string, error: string): ComposeAndSendResult => ({ success: false, code, error })

function hashJson(v: unknown): string {
  return b64uEncode(sha256(canonicalJsonBytes(v as CanonicalJsonValue)))
}

function decodeBytes(b64: string): Uint8Array {
  // Accept standard base64 as well as base64url.
  return b64uDecode(b64.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'))
}

async function defaultCanSend(handshakeId: string) {
  const { canPerform } = await import('../vault/capabilityBroker')
  return canPerform('beap_send', { handshakeId })
}

export async function composeAndSend(db: any, params: ComposeAndSendParams, deps: ComposeDeps): Promise<ComposeAndSendResult> {
  const msgId = params?._beapMsgId ?? `compose-${Date.now().toString(36)}`
  const { encoding, handshakeId, delivery } = params ?? ({} as ComposeAndSendParams)
  if (!db) return fail('DB_UNAVAILABLE', 'Database unavailable')
  if (encoding !== 'qBEAP' && encoding !== 'pBEAP') return fail('INVALID_PARAMS', 'encoding must be qBEAP or pBEAP')
  if (typeof handshakeId !== 'string' || !handshakeId.trim()) return fail('INVALID_PARAMS', 'handshakeId is required')
  const method = delivery?.method
  if (method !== 'p2p' && method !== 'email' && method !== 'download') return fail('INVALID_PARAMS', 'delivery.method')
  if (encoding === 'pBEAP' && method === 'p2p') return fail('INVALID_PARAMS', 'pBEAP is sent by email or download')
  if (params.sendSource !== USER_PACKAGE_BUILDER_SEND_SOURCE) {
    return fail('INVALID_SEND_SOURCE', 'BEAP send requires explicit user action (Send). Automatic or background sends are disabled.')
  }
  // A sandbox-role node never sends a human-composed BEAP package.
  if (method !== 'download' && isEffectiveSandboxNode(db)) {
    const egress = assertSandboxDataEgressAllowed({ operation: 'beap_send' })
    if (!egress.ok) return fail(egress.code, egress.message)
  }

  const active = diagnoseHandshakeInactive(db, handshakeId, new Date())
  if (!active.active) return fail('HANDSHAKE_INACTIVE', active.reason)
  const cap = await (deps.canSend ?? defaultCanSend)(handshakeId)
  if (!cap.allowed) return fail(cap.reasonCode ?? 'NOT_ALLOWED', cap.userMessage ?? 'Sending is not allowed')
  const record = getHandshakeRecord(db, handshakeId)
  if (!record) return fail('HANDSHAKE_NOT_FOUND', 'Handshake not found')

  const local = getHandshakeHybridPublicKeys(db, handshakeId)
  if (!local) {
    return fail('HANDSHAKE_KEYS_MISSING', 'This handshake has no local key set (vault locked or handshake from an older version). Nothing was sent.')
  }
  const signer: BeapSigner = {
    kid: local.sig_kid,
    signBody: (type, version, body) => signBodyForHandshake(db, handshakeId, type, version, body),
  }

  let targetEndpoint = ''
  if (method === 'p2p') {
    targetEndpoint = record.p2p_endpoint?.trim() ?? ''
    if (!targetEndpoint) return fail('NO_P2P_ENDPOINT', 'Recipient has no P2P endpoint')
  }

  let attachments: Array<{ class: string; mime: string; bytes: Uint8Array }>
  try {
    attachments = (params.attachments ?? []).map((a) => {
      if (!a || typeof a.mime !== 'string' || typeof a.data_b64 !== 'string') throw new Error('attachment')
      return { class: typeof a.class === 'string' && a.class ? a.class : 'original', mime: a.mime, bytes: decodeBytes(a.data_b64) }
    })
  } catch {
    return fail('INVALID_PARAMS', 'attachments must carry mime and base64 data')
  }

  const templateHash = hashJson(BEAP_TEMPLATE_ID)
  const policyHash = hashJson(params.policy ?? {})
  let pkg: { header: { package_id: string } }
  try {
    if (encoding === 'qBEAP') {
      const pins = getHandshakePins(db, handshakeId)
      if (!pins?.peer_kem_keys || !pins.peer_kem_kid) {
        return fail('PEER_KEYS_NOT_PINNED', 'The peer key set for this handshake is not pinned. Nothing was sent.')
      }
      if (!params.content || typeof params.content !== 'object' || Array.isArray(params.content)) {
        return fail('INVALID_PARAMS', 'content is required for qBEAP')
      }
      pkg = await buildQBeapV3({
        handshakeId,
        recipientKem: decodeKemPublicKeys(pins.peer_kem_keys),
        signer,
        content: params.content,
        attachments,
        inner: params.inner ?? DEFAULT_INNER,
        templateHash,
        policyHash,
        purpose: params.purpose ?? 'message',
      })
    } else {
      if (typeof params.publicText !== 'string') return fail('INVALID_PARAMS', 'publicText is required for pBEAP')
      pkg = buildPBeapV3({
        signer,
        signerRef: { kind: 'handshake', handshake_id: handshakeId },
        text: params.publicText,
        attachments: attachments.map((a) => ({ mime: a.mime, bytes: a.bytes })),
        templateHash,
        policyHash,
        processingEvents: (params.processingEvents ?? null) as CanonicalJsonValue,
      })
    }
  } catch (e) {
    if (e instanceof BeapV3Error) return fail(`BEAP_${e.code}`, e.message)
    return fail('BUILD_FAILED', e instanceof Error ? e.message : 'build failed')
  }

  const packageJson = JSON.stringify(pkg)
  if (utf8(packageJson).length > MAX_WIRE_BYTES) return fail('BEAP_LIMIT', 'package too large for transport')
  const packageId = pkg.header.package_id
  const filename = `beap_${packageId}.beap`
  const base = { encoding, package_id: packageId, filename, delivery: method }
  console.log(`[BEAP_MSG_SEND] composed messageId=${msgId} encoding=${encoding} handshake=${handshakeId} delivery=${method} bytes=${packageJson.length}`)

  if (method === 'download') return { success: true, ...base, packageJson }

  if (method === 'email') {
    const d = delivery as Extract<ComposeDelivery, { method: 'email' }>
    const peer = record.local_role === 'initiator' ? record.acceptor : record.initiator
    const to = d.to?.trim() || (encoding === 'qBEAP' ? peer?.email?.trim() : '') || ''
    if (!to) return { ...fail('NO_EMAIL_ADDRESS', 'No email address available for delivery'), ...base }
    const sent = await sendBeapPackageViaEmail({
      fromAccountId: d.fromAccountId,
      to,
      subject: d.subject?.trim() || (encoding === 'qBEAP' ? 'BEAP™ Secure Message' : 'BEAP™ Public Message'),
      bodyText:
        d.bodyText?.trim() ||
        (encoding === 'qBEAP'
          ? 'Private BEAP™ package attached. Open with a BEAP-compatible client.'
          : 'BEAP™ Public package attached.'),
      filename,
      packageJson,
    })
    if (!sent.success) return { ...fail('EMAIL_SEND_FAILED', sent.error ?? 'Email send failed'), ...base }
    return { success: true, ...base, to, messageId: sent.messageId }
  }

  const p2p = await deps.deliverP2P(db, handshakeId, targetEndpoint, pkg, msgId)
  return { ...p2p, ...base, success: p2p.success === true }
}

/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../../handshake/handshakeRpc', () => ({
  composeAndSendBeap: vi.fn(),
}))

import { composeAndSendBeap } from '../../../handshake/handshakeRpc'
import { executeDeliveryAction } from '../BeapPackageBuilder'
import type { BeapPackageConfig } from '../BeapPackageBuilder'

/** Step 9: p2p sends go through main `beap.composeAndSend`; the UI result mapping is unchanged. */
describe('executeDeliveryAction p2p — compose result mapping', () => {
  beforeEach(() => {
    vi.mocked(composeAndSendBeap).mockReset()
  })

  it('passes p2pOutboundDebug on DeliveryResult when RPC returns outbound_debug', async () => {
    vi.mocked(composeAndSendBeap).mockResolvedValue({
      success: false,
      error: 'HTTP 400 — {"error":"Bad request"}',
      queued: false,
      code: 'REQUEST_INVALID',
      http_status: 400,
      response_body_snippet: '{"error":"Bad request"}',
      failure_class: 'PAYLOAD_PERMANENT',
      healing_status: 'STOPPED_REQUIRES_FIX',
      outbound_debug: {
        route: 'direct',
        url: 'https://peer.example/beap',
        method: 'POST',
        content_type: 'application/json',
        content_length_bytes: 120,
        body_type: 'json_string',
        top_level_keys: ['header', 'metadata'],
        body_looks_double_encoded: false,
        request_shape: {
          value_kind: 'object',
          top_level_keys: [],
          has_top_level_handshake_id: false,
          has_capsule_type_key: false,
          looks_like_beap_message_package: true,
          looks_like_relay_capsule_envelope: false,
          has_message_header_receiver_binding_handshake_id: true,
        },
        http_status: 400,
        response_body_snippet: '{"error":"Bad request"}',
      },
    })

    const config = {
      recipientMode: 'private' as const,
      deliveryMethod: 'p2p' as const,
      selectedRecipient: {
        handshake_id: 'hs-1',
        p2pEndpoint: 'https://peer.example/beap',
        counterparty_email: 'a@b.com',
        counterparty_user_id: 'u',
        sharing_mode: 'reciprocal' as const,
        receiver_fingerprint_short: 'x',
        receiver_fingerprint_full: 'y',
        receiver_display_name: 'R',
        receiver_organization: '',
        receiver_email_list: ['a@b.com'],
      },
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      emailTo: '',
      subject: '',
      messageBody: 'hi',
      attachments: [],
    } satisfies BeapPackageConfig

    const r = await executeDeliveryAction(config)
    expect(r.success).toBe(false)
    expect(r.code).toBe('REQUEST_INVALID')
    expect(r.queued).toBe(false)
    expect(r.p2pOutboundDebug?.url).toBe('https://peer.example/beap')
    expect(r.message).toContain('HTTP 400')
  })

  it('BACKOFF_WAIT does not imply retry countdown text for REQUEST_INVALID', async () => {
    vi.mocked(composeAndSendBeap).mockResolvedValue({
      success: false,
      error: 'bad',
      code: 'REQUEST_INVALID',
      queued: false,
      http_status: 400,
    })
    const config = {
      recipientMode: 'private' as const,
      deliveryMethod: 'p2p' as const,
      selectedRecipient: {
        handshake_id: 'hs-1',
        p2pEndpoint: 'https://peer.example/beap',
        counterparty_email: 'a@b.com',
        counterparty_user_id: 'u',
        sharing_mode: 'reciprocal' as const,
        receiver_fingerprint_short: 'x',
        receiver_fingerprint_full: 'y',
        receiver_display_name: 'R',
        receiver_organization: '',
        receiver_email_list: ['a@b.com'],
      },
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      emailTo: '',
      subject: '',
      messageBody: 'hi',
      attachments: [],
    } satisfies BeapPackageConfig
    const r = await executeDeliveryAction(config)
    expect(r.message?.includes('Retry available')).toBe(false)
    expect(r.p2pCooldownUntilMs).toBeUndefined()
  })

  it('HTTP 202 queued: success, not failure, with offline message', async () => {
    vi.mocked(composeAndSendBeap).mockResolvedValue({
      success: true,
      delivered: false,
      relayTransportAccepted: true,
      queued: true,
      code: 'QUEUED_RECIPIENT_OFFLINE',
      coordinationRelayDelivery: 'queued_recipient_offline',
    })
    const config = {
      recipientMode: 'private' as const,
      deliveryMethod: 'p2p' as const,
      selectedRecipient: {
        handshake_id: 'hs-1',
        p2pEndpoint: 'https://peer.example/beap',
        counterparty_email: 'a@b.com',
        counterparty_user_id: 'u',
        sharing_mode: 'reciprocal' as const,
        receiver_fingerprint_short: 'x',
        receiver_fingerprint_full: 'y',
        receiver_display_name: 'R',
        receiver_organization: '',
        receiver_email_list: ['a@b.com'],
      },
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      emailTo: '',
      subject: '',
      messageBody: 'hi',
      attachments: [],
    } satisfies BeapPackageConfig

    const r = await executeDeliveryAction(config)
    expect(r.success).toBe(true)
    expect(r.delivered).toBe(false)
    expect(r.queued).toBe(true)
    expect(r.coordinationRelayDelivery).toBe('queued_recipient_offline')
    expect(r.message).toContain('Queued')
    expect(r.message).toContain('offline')
  })

  it('sets p2pRelayAcceptedPendingIngest when relay succeeds without recipient ingest confirmation', async () => {
    vi.mocked(composeAndSendBeap).mockResolvedValue({
      success: true,
      delivered: true,
      coordinationRelayDelivery: 'pushed_live',
      recipient_ingest_confirmed: false,
    })
    const config = {
      recipientMode: 'private' as const,
      deliveryMethod: 'p2p' as const,
      selectedRecipient: {
        handshake_id: 'hs-1',
        p2pEndpoint: 'https://peer.example/beap',
        counterparty_email: 'a@b.com',
        counterparty_user_id: 'u',
        sharing_mode: 'reciprocal' as const,
        receiver_fingerprint_short: 'x',
        receiver_fingerprint_full: 'y',
        receiver_display_name: 'R',
        receiver_organization: '',
        receiver_email_list: ['a@b.com'],
      },
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      emailTo: '',
      subject: '',
      messageBody: 'hi',
      attachments: [],
    } satisfies BeapPackageConfig

    const r = await executeDeliveryAction(config)
    expect(r.success).toBe(true)
    expect(r.message).toBe('Message sent')
    expect(r.delivered).toBe(true)
    expect(r.recipientIngestConfirmed).toBe(false)
    expect(r.p2pRelayAcceptedPendingIngest).toBe(true)
    expect(r.coordinationRelayDelivery).toBe('pushed_live')
  })

  it('sets recipientIngestConfirmed when Electron reports recipient_ingest_confirmed', async () => {
    vi.mocked(composeAndSendBeap).mockResolvedValue({
      success: true,
      delivered: true,
      coordinationRelayDelivery: 'pushed_live',
      recipient_ingest_confirmed: true,
    })
    const config = {
      recipientMode: 'private' as const,
      deliveryMethod: 'p2p' as const,
      selectedRecipient: {
        handshake_id: 'hs-1',
        p2pEndpoint: 'https://peer.example/beap',
        counterparty_email: 'a@b.com',
        counterparty_user_id: 'u',
        sharing_mode: 'reciprocal' as const,
        receiver_fingerprint_short: 'x',
        receiver_fingerprint_full: 'y',
        receiver_display_name: 'R',
        receiver_organization: '',
        receiver_email_list: ['a@b.com'],
      },
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      emailTo: '',
      subject: '',
      messageBody: 'hi',
      attachments: [],
    } satisfies BeapPackageConfig

    const r = await executeDeliveryAction(config)
    expect(r.success).toBe(true)
    expect(r.message).toBe('Message sent')
    expect(r.delivered).toBe(true)
    expect(r.recipientIngestConfirmed).toBe(true)
    expect(r.p2pRelayAcceptedPendingIngest).toBeUndefined()
  })

  it('includes clientSendFailureDebug when transport fails without outbound_debug', async () => {
    vi.mocked(composeAndSendBeap).mockResolvedValue({
      success: false,
      error: 'network down',
      queued: false,
    })
    const config = {
      recipientMode: 'private' as const,
      deliveryMethod: 'p2p' as const,
      selectedRecipient: {
        handshake_id: 'hs-1',
        p2pEndpoint: 'https://peer.example/beap',
        counterparty_email: 'a@b.com',
        counterparty_user_id: 'u',
        sharing_mode: 'reciprocal' as const,
        receiver_fingerprint_short: 'x',
        receiver_fingerprint_full: 'y',
        receiver_display_name: 'R',
        receiver_organization: '',
        receiver_email_list: ['a@b.com'],
      },
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      emailTo: '',
      subject: '',
      messageBody: 'hi',
      attachments: [],
    } satisfies BeapPackageConfig
    const r = await executeDeliveryAction(config)
    expect(r.success).toBe(false)
    expect(r.clientSendFailureDebug?.kind).toBe('client_send_failure')
    expect(r.clientSendFailureDebug?.phase).toBe('p2p_transport')
  })

  it('sends content only: qBEAP params for the handshake, no keys and no package', async () => {
    vi.mocked(composeAndSendBeap).mockResolvedValue({ success: true, delivered: true, recipient_ingest_confirmed: true })
    const config = {
      recipientMode: 'private' as const,
      deliveryMethod: 'p2p' as const,
      selectedRecipient: {
        handshake_id: 'hs-1',
        p2pEndpoint: 'https://peer.example/beap',
        counterparty_email: 'a@b.com',
        counterparty_user_id: 'u',
        sharing_mode: 'reciprocal' as const,
        receiver_fingerprint_short: 'x',
        receiver_fingerprint_full: 'y',
        receiver_display_name: 'R',
        receiver_organization: 'Org',
        receiver_email_list: ['a@b.com'],
      },
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      emailTo: '',
      subject: 'Subj',
      messageBody: 'transport text',
      encryptedMessage: 'private text',
      attachments: [],
      originalFiles: [{ attachmentId: 'a1', filename: 'f.pdf', mime: 'application/pdf', base64: 'AQID' }],
      inboxResponsePathMetadata: { sandbox_clone: true },
    } satisfies BeapPackageConfig
    const r = await executeDeliveryAction(config)
    expect(r.success).toBe(true)
    const params = vi.mocked(composeAndSendBeap).mock.calls[0][0] as any
    expect(params.encoding).toBe('qBEAP')
    expect(params.handshakeId).toBe('hs-1')
    expect(params.delivery).toEqual({ method: 'p2p' })
    expect(params.purpose).toBe('sandbox_clone')
    expect(params.content.body).toBe('private text')
    expect(params.content.transport_plaintext).toBe('transport text')
    expect(params.content.receiver).toEqual({ display_name: 'R', organization: 'Org' })
    expect(params.content.artefacts[0]).toMatchObject({ index: 0, class: 'original', attachmentId: 'a1', filename: 'f.pdf' })
    expect(params.attachments).toEqual([{ class: 'original', mime: 'application/pdf', data_b64: 'AQID' }])
    expect(params.inner.inbox_response_path).toEqual({ sandbox_clone: true })
    expect(JSON.stringify(params)).not.toMatch(/x25519|mlkem|publicKey|privateKey|signature/i)
  })

  it('a compose refusal from main (keys missing) is terminal, not queued for retry', async () => {
    vi.mocked(composeAndSendBeap).mockResolvedValue({ success: false, code: 'HANDSHAKE_KEYS_MISSING', error: 'no keys' } as any)
    const r = await executeDeliveryAction({
      recipientMode: 'private',
      deliveryMethod: 'p2p',
      selectedRecipient: { handshake_id: 'hs-1', receiver_email_list: ['a@b.com'] } as any,
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      messageBody: 'hi',
    })
    expect(r.success).toBe(false)
    expect(r.code).toBe('HANDSHAKE_KEYS_MISSING')
    expect(r.queued).toBe(false)
  })

  it('public packages without a handshake are refused before main is called', async () => {
    const r = await executeDeliveryAction({
      recipientMode: 'public',
      deliveryMethod: 'email',
      selectedRecipient: null,
      emailTo: 'x@y.z',
      senderFingerprint: 's',
      senderFingerprintShort: 'ss',
      messageBody: 'hello world',
    })
    expect(r.success).toBe(false)
    expect(r.code).toBe('PBEAP_SIGNER_UNAVAILABLE')
    expect(composeAndSendBeap).not.toHaveBeenCalled()
  })
})

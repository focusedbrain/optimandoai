/**
 * BeapPackageBuilder (step 9): the client prepares content and calls main `beap.composeAndSend`;
 * main builds, seals and signs. These tests cover the client half: policy gating, transport-leak
 * prevention, the parameter mapping and the refusals. Build/seal/sign is tested in electron main
 * (beap/__tests__/beapV3.test.ts, composeAndSend.test.ts).
 */
import { describe, it, expect } from 'vitest'
import {
  buildPackage,
  buildDraftEmailPackage,
  executeDeliveryAction,
  extractAutomationTags,
  prepareComposeParams,
  toCanonicalJsonSafe,
  type BeapPackageConfig,
  type DraftBuildPolicy,
} from '../BeapPackageBuilder'

const createBaseConfig = (): Omit<BeapPackageConfig, 'recipientMode'> => ({
  deliveryMethod: 'email',
  selectedRecipient: {
    handshake_id: 'test-hs-123',
    counterparty_email: 'test@example.com',
    counterparty_user_id: 'u-test',
    sharing_mode: 'reciprocal',
    receiver_fingerprint_short: 'ABC1…2345',
    receiver_fingerprint_full: 'ABC123456789012345678901234567890123456789012345',
    receiver_display_name: 'Test Recipient',
    receiver_organization: 'Test Org',
    receiver_email_list: ['test@example.com'],
  },
  senderFingerprint: 'SENDER123456789012345678901234567890123456789012',
  senderFingerprintShort: 'SND1…6789',
  emailTo: 'test@example.com',
  subject: 'Test Message',
  messageBody: 'This is the transport plaintext message.',
  attachments: [],
})

const createPrivateConfig = (overrides: Partial<BeapPackageConfig> = {}): BeapPackageConfig => ({
  ...createBaseConfig(),
  recipientMode: 'private',
  ...overrides,
})

/** pBEAP is signed with the handshake key in main, so the public config keeps the handshake. */
const createPublicConfig = (overrides: Partial<BeapPackageConfig> = {}): BeapPackageConfig => ({
  ...createBaseConfig(),
  recipientMode: 'public',
  ...overrides,
})

describe('Transport Leak Prevention', () => {
  it('the private message travels only in the sealed content, never in transport fields', () => {
    const SECRET = 'SECRET123_CONFIDENTIAL_DATA'
    const r = prepareComposeParams(createPrivateConfig({ messageBody: 'Hello, please see attached package.', encryptedMessage: SECRET }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const { content, ...rest } = r.params
    expect(JSON.stringify(content)).toContain(SECRET)
    expect(JSON.stringify(rest)).not.toContain(SECRET)
    expect((r.params.delivery as { bodyText?: string }).bodyText).toBe('Hello, please see attached package.')
  })

  it('succeeds when public transport text matches the private message (independent fields)', () => {
    const SAME = 'SAME_USER_CHOICE_TEXT'
    expect(prepareComposeParams(createPrivateConfig({ messageBody: `Here is the message: ${SAME}`, encryptedMessage: SAME })).ok).toBe(true)
  })

  it('a short transport text is replaced by the safe default email body', () => {
    const r = prepareComposeParams(createPrivateConfig({ messageBody: 'hi', encryptedMessage: 'secret' }))
    if (!r.ok) throw new Error(r.error)
    expect((r.params.delivery as { bodyText?: string }).bodyText).toMatch(/Private BEAP/)
  })
})

describe('Policy Gating', () => {
  it('refuses qBEAP when policy requires an encrypted message but none is provided', () => {
    const policy: DraftBuildPolicy = { requiresEncryptedMessage: true }
    const r = prepareComposeParams(createPrivateConfig({ encryptedMessage: '', policy }))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('Encrypted message required')
  })

  it('passes when policy requires an encrypted message and it is provided', () => {
    const policy: DraftBuildPolicy = { requiresEncryptedMessage: true }
    expect(prepareComposeParams(createPrivateConfig({ encryptedMessage: 'This is the encrypted content.', policy })).ok).toBe(true)
  })

  it('refuses when policy requires private triggers but tags are in plaintext', () => {
    const policy: DraftBuildPolicy = { requiresPrivateTriggersInEncryptedOnly: true }
    const r = prepareComposeParams(createPrivateConfig({ messageBody: 'Hello #process this request', encryptedMessage: 'Secret data here', policy }))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('Automation tags in plaintext are forbidden')
  })

  it('passes without policy restrictions', () => {
    expect(prepareComposeParams(createPrivateConfig({ encryptedMessage: '', policy: {} })).ok).toBe(true)
  })
})

describe('extractAutomationTags', () => {
  it('should extract simple hashtags', () => {
    const text = 'Please #process this #request immediately'
    const tags = extractAutomationTags(text)
    
    expect(tags).toEqual(['#process', '#request'])
  })

  it('should handle tags with special characters', () => {
    const text = '#tag-with-dash #tag_with_underscore #tag:colon #tag.dot'
    const tags = extractAutomationTags(text)
    
    expect(tags).toEqual(['#tag-with-dash', '#tag_with_underscore', '#tag:colon', '#tag.dot'])
  })

  it('should deduplicate tags preserving first occurrence', () => {
    const text = '#duplicate hello #other #duplicate world'
    const tags = extractAutomationTags(text)
    
    expect(tags).toEqual(['#duplicate', '#other'])
  })

  it('should preserve case', () => {
    const text = '#CamelCase #lowercase #UPPERCASE'
    const tags = extractAutomationTags(text)
    
    expect(tags).toEqual(['#CamelCase', '#lowercase', '#UPPERCASE'])
  })

  it('should return empty array for text without tags', () => {
    const text = 'No hashtags here, just regular text'
    const tags = extractAutomationTags(text)
    
    expect(tags).toEqual([])
  })

  it('should return empty array for empty/null input', () => {
    expect(extractAutomationTags('')).toEqual([])
    expect(extractAutomationTags(null as unknown as string)).toEqual([])
  })
})

describe('pBEAP Public Mode', () => {
  it('maps to pBEAP signed by the handshake, public payload as JSON text', () => {
    const r = prepareComposeParams(createPublicConfig({ messageBody: 'This is a public message' }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.params.encoding).toBe('pBEAP')
    expect(r.params.handshakeId).toBe('test-hs-123')
    expect(JSON.parse(r.params.publicText!).body).toBe('This is a public message')
    expect(r.params.content).toBeUndefined()
  })

  it('ignores policy.requiresEncryptedMessage for pBEAP', () => {
    expect(prepareComposeParams(createPublicConfig({ messageBody: 'Public message', policy: { requiresEncryptedMessage: true } })).ok).toBe(true)
  })

  it('refuses pBEAP without a handshake signer and pBEAP over p2p', () => {
    const noHs = prepareComposeParams(createPublicConfig({ selectedRecipient: null }))
    expect(noHs.ok).toBe(false)
    if (!noHs.ok) expect(noHs.code).toBe('PBEAP_SIGNER_UNAVAILABLE')
    expect(prepareComposeParams(createPublicConfig({ deliveryMethod: 'p2p' })).ok).toBe(false)
  })
})

describe('Workspace Structure Guard', () => {
  it('should have expected workspace mode values', () => {
    for (const method of ['email', 'download', 'p2p'] as const) {
      expect(createPrivateConfig({ deliveryMethod: method }).deliveryMethod).toBe(method)
    }
  })

  it('includes automation metadata with the receiver authority flag in the qBEAP content', () => {
    const r = prepareComposeParams(createPrivateConfig({ messageBody: 'Hello #process', encryptedMessage: 'Secret #trigger content' }))
    if (!r.ok) throw new Error(r.error)
    const automation = (r.params.content as any).automation
    expect(automation.receiverHasFinalAuthority).toBe(true)
    expect(automation.tags).toEqual(expect.arrayContaining(['#trigger', '#process']))
    expect(r.params.inner?.processing_events).toBeTruthy()
  })
})

describe('No building in the client', () => {
  it('buildPackage refuses: packages are built in desktop main', async () => {
    const result = await buildPackage(createPrivateConfig({ encryptedMessage: 'test' }))
    expect(result.success).toBe(false)
    expect(result.code).toBe('BUILD_IN_MAIN')
    expect(result.package).toBeUndefined()
  })

  it('buildDraftEmailPackage returns the canonical failure shape', async () => {
    const result = await buildDraftEmailPackage(createPrivateConfig({ encryptedMessage: 'test' }))
    expect(result.success).toBe(false)
    expect(typeof result.error).toBe('string')
    expect(result.silentMode).toBe(false)
    expect(result.packageId).toBeUndefined()
  })
})

describe('toCanonicalJsonSafe', () => {
  it('drops undefined and turns non-integers into strings', () => {
    expect(toCanonicalJsonSafe({ a: 1, b: 0.5, c: undefined, d: [1.5, undefined], e: { f: 'x' } })).toEqual({
      a: 1,
      b: '0.5',
      d: ['1.5', null],
      e: { f: 'x' },
    })
  })
})

describe('executeDeliveryAction — clientSendFailureDebug', () => {
  it('includes clientSendFailureDebug when preparation fails (validation)', async () => {
    const r = await executeDeliveryAction(createPrivateConfig({ deliveryMethod: 'download', selectedRecipient: null }))
    expect(r.success).toBe(false)
    expect(r.clientSendFailureDebug?.kind).toBe('client_send_failure')
    expect(r.clientSendFailureDebug?.phase).toBe('package_build')
    expect(r.clientSendFailureDebug?.message).toMatch(/PRIVATE mode requires|handshake recipient|handshake binding/i)
  })
})

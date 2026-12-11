/**
 * H — internal connections (profile internal_device) never carry the privacy block.
 * Sender: never attached, whatever the switch says. Receive: an internal initiate with a block
 * is refused. Preview: no block shown, so none hashed.
 */
import { describe, test, expect, vi } from 'vitest'
import os from 'node:os'

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }))

import { checkOfferingPrivacy, validatePrivacyBlock } from '../privacyBlock'
import { privacyBlockForHandshake, PRIVACY_OFFERING_DEFAULTS, buildPrivacyBlock } from '../../config/privacyOffering'
import { buildConnectOfferPreview } from '../connectOfferStaging'
import {
  connectOfferIsInternal,
  connectOfferPrivacyInfo,
  INTERNAL_CONNECTION_NOTE,
} from '../../../../../../packages/shared/src/handshake/connectOfferPreview'

const relay = { use_coordination: true, coordination_url: 'https://relay', relay_mode: 'local' as const }
const configured = {
  ...PRIVACY_OFFERING_DEFAULTS,
  controller_name: 'Example Controller Ltd',
  privacy_contact: 'privacy@example.invalid',
  objection_contact: 'objection@example.invalid',
  notice_text: 'Notice.',
  notice_version: 'n-1',
  terms_text: 'Terms.',
  terms_version: 't-1',
}
const validBlock = buildPrivacyBlock(PRIVACY_OFFERING_DEFAULTS, 'provider_relay')

function offerRow(profileId: string, core: Record<string, unknown>) {
  return {
    offer_id: 'off-1',
    handshake_id: 'hs-1',
    profile_id: profileId,
    ingress_path: 'optirando_code_entry',
    staged_at: '2026-12-11T00:00:00.000Z',
    expires_at: '2026-12-18T00:00:00.000Z',
    capsule_hash: 'c'.repeat(64),
    sender_email: 'me@example.com',
    receiver_email: 'me@example.com',
    capsule_json: JSON.stringify({ wire_v4: { core } }),
  } as any
}

describe('H — no privacy block for internal connections', () => {
  test('the default block is valid (fixture check)', () => {
    expect(validatePrivacyBlock(validBlock).ok).toBe(true)
  })

  test('sender: never attached to an internal connection, even with the switch on', () => {
    expect(privacyBlockForHandshake('internal', true, relay, configured)).toEqual({ ok: true, block: null })
    expect(privacyBlockForHandshake('internal', false, relay, configured)).toEqual({ ok: true, block: null })
    // Mutual with the switch on: attached.
    const mutual = privacyBlockForHandshake('mutual', true, relay, configured)
    expect(mutual.ok && mutual.block !== null && validatePrivacyBlock(mutual.block).ok).toBe(true)
  })

  test('receive: an internal initiate is never required to carry a block, and one that does is refused', () => {
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'publisher' }, handshake_type: 'internal' })).toEqual({ ok: true, block: null })
    const withBlock = checkOfferingPrivacy({ handshake_type: 'internal', privacy: validBlock })
    expect(withBlock.ok).toBe(false)
    expect(!withBlock.ok && withBlock.reason).toMatch(/internal connection carries no privacy block/)
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'free' }, handshake_type: 'internal', privacy: { purpose: 'x' } }).ok).toBe(false)
  })

  test('preview: an internal offer shows no block and hashes none; an external one does', () => {
    // An internal core with a block is refused at staging; the preview stays defensive anyway.
    const coreInternal = { handshake_type: 'internal', tierSignals: { plan: 'publisher' }, privacy: validBlock }
    const coreExternal = { tierSignals: { plan: 'publisher' }, privacy: validBlock }
    const pInt = buildConnectOfferPreview(offerRow('internal_device', coreInternal))
    const pIntNoBlock = buildConnectOfferPreview(offerRow('internal_device', { handshake_type: 'internal', tierSignals: { plan: 'publisher' } }))
    const pExt = buildConnectOfferPreview(offerRow('legacy_v0', coreExternal))
    expect(pInt.preview.privacy).toBeUndefined()
    // The hash covers exactly what is shown: same as the offer without any block.
    expect(pInt.preview_hash).toBe(pIntNoBlock.preview_hash)
    expect(pExt.preview.privacy).toEqual(validBlock)
    expect(pExt.preview_hash).not.toBe(buildConnectOfferPreview(offerRow('legacy_v0', { tierSignals: { plan: 'publisher' } })).preview_hash)

    // Display (shared): internal → note, no privacy section; external → privacy rows.
    expect(connectOfferIsInternal(pInt)).toBe(true)
    expect(connectOfferPrivacyInfo(pInt)).toBeNull()
    // Even a preview that carried a block is not shown for internal_device.
    expect(connectOfferPrivacyInfo({ ...pInt, preview: { ...pInt.preview, privacy: validBlock as any } })).toBeNull()
    expect(connectOfferIsInternal(pExt)).toBe(false)
    expect(connectOfferPrivacyInfo(pExt)?.rows.find((r) => r.label === 'Controller')?.value).toBe(validBlock.controller_name)
    expect(INTERNAL_CONNECTION_NOTE).toBe(
      'Internal connection between your own devices under one account. No third party is involved; no separate privacy agreement applies.',
    )
  })
})

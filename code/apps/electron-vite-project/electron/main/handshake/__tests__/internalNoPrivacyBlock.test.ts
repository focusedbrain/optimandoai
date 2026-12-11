/**
 * H — internal connections (profile internal_device) never carry the privacy block.
 * Sender: never attached, whatever the plan or attach_for_all_plans. Plan rule: not
 * required for an internal offering. Preview: not shown, so not hashed. The publisher
 * plan still requires and shows the block for every other offering.
 */
import { describe, test, expect, vi } from 'vitest'
import os from 'node:os'

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }))

import { checkOfferingPrivacy, PRIVACY_REQUIRED_PLANS, validatePrivacyBlock } from '../privacyBlock'
import { privacyBlockForOffering, PRIVACY_OFFERING_DEFAULTS, buildPrivacyBlock } from '../../config/privacyOffering'
import { buildConnectOfferPreview } from '../connectOfferStaging'
import {
  connectOfferIsInternal,
  connectOfferPrivacyInfo,
  INTERNAL_CONNECTION_NOTE,
} from '../../../../../../packages/shared/src/handshake/connectOfferPreview'

const relay = { use_coordination: true, coordination_url: 'https://relay', relay_mode: 'local' as const }
const attachAll = { ...PRIVACY_OFFERING_DEFAULTS, attach_for_all_plans: true }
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

  test('sender: never attached to an internal offering, for publisher and with attach_for_all_plans', () => {
    expect(privacyBlockForOffering('publisher', relay, PRIVACY_REQUIRED_PLANS, attachAll, { internal: true })).toBeNull()
    expect(privacyBlockForOffering('free', relay, PRIVACY_REQUIRED_PLANS, attachAll, { internal: true })).toBeNull()
    // External publisher: still attached.
    const ext = privacyBlockForOffering('publisher', relay, PRIVACY_REQUIRED_PLANS, PRIVACY_OFFERING_DEFAULTS, { internal: false })
    expect(ext).not.toBeNull()
    expect(validatePrivacyBlock(ext).ok).toBe(true)
  })

  test('plan rule: not required for an internal publisher offering; still required for an external one', () => {
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'publisher' }, handshake_type: 'internal' })).toEqual({ ok: true, block: null })
    const ext = checkOfferingPrivacy({ tierSignals: { plan: 'publisher' } })
    expect(ext.ok).toBe(false)
    // A present block is still validated, internal or not (fail closed).
    expect(checkOfferingPrivacy({ tierSignals: { plan: 'free' }, handshake_type: 'internal', privacy: { purpose: 'x' } }).ok).toBe(false)
  })

  test('preview: an internal offer shows no block and hashes none; an external one does', () => {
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

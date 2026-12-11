/**
 * Preload forwarding: allowlisted handshake:accept fields; `buildHandshakeAcceptSafeOpts` is pure.
 */
import { describe, it, expect } from 'vitest'
import { buildHandshakeAcceptSafeOpts } from '../handshakeAcceptSafeOpts'

const MOCK_X25519_B64 = 'dGVzdC14MjU1MTktcHViLWtleS1iNjQ='

describe('buildHandshakeAcceptSafeOpts (preload handshake:accept)', () => {
  it('T5_drops_every_key_field__main_generates_the_key_sets', () => {
    const safe = buildHandshakeAcceptSafeOpts({
      senderX25519PublicKeyB64: MOCK_X25519_B64,
      sender_x25519_public_key_b64: MOCK_X25519_B64,
      key_agreement: { x25519_public_key_b64: MOCK_X25519_B64, mlkem768_public_key_b64: MOCK_X25519_B64 },
      senderMlkem768PublicKeyB64: MOCK_X25519_B64,
      senderMlkem768SecretKeyB64: MOCK_X25519_B64,
      policy_selections: { cloud_ai: false },
    })
    expect(safe).toEqual({ policy_selections: { cloud_ai: false } })
  })

  it('T6_policy_only', () => {
    const r = buildHandshakeAcceptSafeOpts({ policy_selections: { cloud_ai: true } })
    expect(r).toEqual({ policy_selections: { cloud_ai: true } })
  })

  it('T8_preserves_internal_routing_string_fields', () => {
    const s = buildHandshakeAcceptSafeOpts({
      device_role: 'sandbox',
      device_name: ' DevBox ',
      internal_peer_device_id: ' orch-uuid-1 ',
      internal_peer_device_role: ' host ',
      internal_peer_computer_name: ' Other ',
      internal_peer_pairing_code: ' 654321 ',
    })
    expect(s).toEqual({
      device_role: 'sandbox',
      device_name: 'DevBox',
      internal_peer_device_id: 'orch-uuid-1',
      internal_peer_device_role: 'host',
      internal_peer_computer_name: 'Other',
      internal_peer_pairing_code: '654321',
    })
  })

  it('T9_does_not_use_device_role_as_internal_proof__it_is_forwarded_as_UX_only', () => {
    // Without X25519 fields, output still includes device_role for main; main + ipc decide internal via DB.
    const s = buildHandshakeAcceptSafeOpts({ device_role: 'host' })
    expect(s).toEqual({ device_role: 'host' })
  })

  it('T10_forwards_expected_preview_hash_only_as_a_64_char_lowercase_hex_digest', () => {
    const hash = 'ab'.repeat(32)
    expect(buildHandshakeAcceptSafeOpts({ expected_preview_hash: ` ${hash} ` })).toEqual({ expected_preview_hash: hash })
    for (const bad of ['AB'.repeat(32), 'ab'.repeat(31), `${hash}00`, 'not-a-hash', 42, { hash }]) {
      expect(buildHandshakeAcceptSafeOpts({ expected_preview_hash: bad })).toEqual({})
    }
  })

  it('H2: attach_privacy passes only as true; anything else is dropped', () => {
    expect(buildHandshakeAcceptSafeOpts({ attach_privacy: true })).toMatchObject({ attach_privacy: true })
    for (const v of [false, 'true', 1, null, {}]) {
      expect(buildHandshakeAcceptSafeOpts({ attach_privacy: v, device_name: 'x' }) ?? {}).not.toHaveProperty('attach_privacy')
    }
  })
})

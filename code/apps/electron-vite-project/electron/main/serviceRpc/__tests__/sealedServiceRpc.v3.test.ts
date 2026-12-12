/**
 * Sealed service RPC v3 (crypto design 3.5, step 11): seal with the v4 pinned peer keys, open in
 * the design's receiver order, typed failures for every check. Both directions.
 */
import { describe, expect, it } from 'vitest'

import { b64uDecode, b64uEncode } from '@repo/wr-crypto'
import {
  SEALED_RPC_CLOCK_SKEW_MS,
  SEALED_SERVICE_RPC_CAPSULE_TYPE,
  SealedRpcErrorCode,
  openServiceRpc,
  parseSealedServiceRpcEnvelope,
  sealServiceRpc,
  type SealedServiceRpcEnvelope,
} from '../sealedServiceRpc'
import { repinPeerKemKeys } from '../../handshake/peerKeyPins'
import {
  HOST_DEVICE,
  PAIR_HID,
  SANDBOX_DEVICE,
  hostAiRequestInner,
  makeServiceRpcV3Pair,
  makeStrangerKeys,
} from './serviceRpcV3Pair'

function sealRequest(db: any, now = Date.now(), ttlMs?: number): SealedServiceRpcEnvelope {
  const r = sealServiceRpc(
    db,
    {
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      purpose: 'host_ai_request',
      plaintextJson: hostAiRequestInner(),
      ...(ttlMs ? { ttlMs } : {}),
    },
    now,
  )
  if (!r.ok) throw new Error(`seal failed: ${r.code} ${r.message}`)
  return r.envelope
}

describe('sealed service RPC v3 — envelope', () => {
  it('is the relay capsule: one type string, schema 3, signed, no legacy key fields', () => {
    const { sandboxDb } = makeServiceRpcV3Pair()
    const env = sealRequest(sandboxDb)
    expect(env.capsule_type).toBe(SEALED_SERVICE_RPC_CAPSULE_TYPE)
    expect(env.envelope_type).toBe('sealed_service_rpc')
    expect(env.schema_version).toBe(3)
    expect(b64uDecode(env.message_id, 16)).toHaveLength(16)
    expect(env.kem.suite).toBe('WR-KEM-X25519-MLKEM768-HKDFSHA256-AES256GCM-v1')
    expect(Object.keys(env.sig).sort()).toEqual(['ed25519', 'mldsa65'])
    const json = JSON.stringify(env)
    expect(json).not.toMatch(/x25519_pub|salt_b64|ciphertext_b64|peer_x25519/)
    expect(json).not.toContain('"hi"')
    expect(parseSealedServiceRpcEnvelope(JSON.parse(json)).ok).toBe(true)
  })

  it('refuses to seal an inner type that does not match the purpose', () => {
    const { sandboxDb } = makeServiceRpcV3Pair()
    const r = sealServiceRpc(sandboxDb, {
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      purpose: 'mail_delivery',
      plaintextJson: hostAiRequestInner(),
    })
    expect(r).toMatchObject({ ok: false, code: SealedRpcErrorCode.PURPOSE_MISMATCH })
  })

  it('refuses to seal without pinned peer keys (no fallback key source)', () => {
    const { sandboxDb } = makeServiceRpcV3Pair()
    sandboxDb.prepare('UPDATE handshakes SET peer_kem_keys = NULL WHERE handshake_id = ?').run(PAIR_HID)
    const r = sealServiceRpc(sandboxDb, {
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      purpose: 'host_ai_request',
      plaintextJson: hostAiRequestInner(),
    })
    expect(r).toMatchObject({ ok: false, code: SealedRpcErrorCode.NO_PEER_KEYS })
  })

  it('refuses a ttl above the maximum', () => {
    const { sandboxDb } = makeServiceRpcV3Pair()
    const r = sealServiceRpc(sandboxDb, {
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      purpose: 'host_ai_request',
      plaintextJson: hostAiRequestInner(),
      ttlMs: 25 * 60 * 60 * 1000,
    })
    expect(r).toMatchObject({ ok: false, code: SealedRpcErrorCode.INVALID_INPUT })
  })
})

describe('sealed service RPC v3 — open (receiver order)', () => {
  it('round-trips sandbox → host and host → sandbox', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const req = await openServiceRpc(hostDb, JSON.parse(JSON.stringify(sealRequest(sandboxDb))), { localDeviceId: HOST_DEVICE })
    expect(req.ok).toBe(true)
    if (!req.ok) return
    expect(req.innerType).toBe('host_ai_inference_request_v1')
    expect(req.envelope.purpose).toBe('host_ai_request')
    expect(req.record.handshake_id).toBe(PAIR_HID)

    const back = sealServiceRpc(hostDb, {
      handshake_id: PAIR_HID,
      sender_device_id: HOST_DEVICE,
      receiver_device_id: SANDBOX_DEVICE,
      purpose: 'host_ai_response',
      plaintextJson: { type: 'host_ai_inference_result_v1', request_id: 'req-1', output: 'hello' },
    })
    expect(back.ok).toBe(true)
    if (!back.ok) return
    const res = await openServiceRpc(sandboxDb, back.envelope, { localDeviceId: SANDBOX_DEVICE })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.inner.output).toBe('hello')
  })

  it('rejects a tampered ciphertext with BAD_SIGNATURE (the signature covers ct)', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const env = sealRequest(sandboxDb)
    const ct = b64uDecode(env.ct)
    ct[0] ^= 0x01
    const r = await openServiceRpc(hostDb, { ...env, ct: b64uEncode(ct) }, { localDeviceId: HOST_DEVICE })
    expect(r).toMatchObject({ ok: false, code: SealedRpcErrorCode.BAD_SIGNATURE })
  })

  it('rejects a changed header field with BAD_SIGNATURE', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const env = sealRequest(sandboxDb)
    const r = await openServiceRpc(hostDb, { ...env, expires_at: env.expires_at + 1 }, { localDeviceId: HOST_DEVICE })
    expect(r).toMatchObject({ ok: false, code: SealedRpcErrorCode.BAD_SIGNATURE })
  })

  it('rejects a signer other than the pinned peer with SIGNER_MISMATCH', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const env = sealRequest(sandboxDb)
    const r = await openServiceRpc(hostDb, { ...env, sig_kid: makeStrangerKeys().sig_kid }, { localDeviceId: HOST_DEVICE })
    expect(r).toMatchObject({ ok: false, code: SealedRpcErrorCode.SIGNER_MISMATCH })
  })

  it('rejects a second delivery of the same message_id with REPLAY (persistent table)', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const env = sealRequest(sandboxDb)
    expect((await openServiceRpc(hostDb, env, { localDeviceId: HOST_DEVICE })).ok).toBe(true)
    expect(await openServiceRpc(hostDb, env, { localDeviceId: HOST_DEVICE })).toMatchObject({
      ok: false,
      code: SealedRpcErrorCode.REPLAY,
    })
    const rows = hostDb.prepare('SELECT message_id FROM service_rpc_replay').all() as Array<{ message_id: string }>
    expect(rows.map((r) => r.message_id)).toEqual([env.message_id])
  })

  it('prunes replay rows once their envelope can no longer be accepted', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const t0 = Date.now()
    const first = sealRequest(sandboxDb, t0, 60_000)
    expect((await openServiceRpc(hostDb, first, { localDeviceId: HOST_DEVICE, now: t0 })).ok).toBe(true)
    const later = t0 + 60_000 + SEALED_RPC_CLOCK_SKEW_MS + 1
    expect((await openServiceRpc(hostDb, sealRequest(sandboxDb, later), { localDeviceId: HOST_DEVICE, now: later })).ok).toBe(true)
    const ids = (hostDb.prepare('SELECT message_id FROM service_rpc_replay').all() as Array<{ message_id: string }>).map((r) => r.message_id)
    expect(ids).not.toContain(first.message_id)
  })

  it('rejects an expired envelope with EXPIRED and a far-future one with NOT_YET_VALID', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const t0 = Date.now()
    const env = sealRequest(sandboxDb, t0, 1000)
    expect(
      await openServiceRpc(hostDb, env, { localDeviceId: HOST_DEVICE, now: t0 + 1000 + SEALED_RPC_CLOCK_SKEW_MS + 1 }),
    ).toMatchObject({ ok: false, code: SealedRpcErrorCode.EXPIRED })
    const future = sealRequest(sandboxDb, t0 + 2 * 24 * 60 * 60 * 1000)
    expect(await openServiceRpc(hostDb, future, { localDeviceId: HOST_DEVICE, now: t0 })).toMatchObject({
      ok: false,
      code: SealedRpcErrorCode.NOT_YET_VALID,
    })
  })

  it('rejects an envelope addressed to another device with WRONG_RECEIVER', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const r = await openServiceRpc(hostDb, sealRequest(sandboxDb), { localDeviceId: 'dev-other' })
    expect(r).toMatchObject({ ok: false, code: SealedRpcErrorCode.WRONG_RECEIVER })
  })

  it('rejects a capsule for an unknown handshake with NO_HANDSHAKE', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const env = sealRequest(sandboxDb)
    hostDb.prepare('DELETE FROM handshakes WHERE handshake_id = ?').run(PAIR_HID)
    expect(await openServiceRpc(hostDb, env, { localDeviceId: HOST_DEVICE })).toMatchObject({
      ok: false,
      code: SealedRpcErrorCode.NO_HANDSHAKE,
    })
  })

  it('rejects a structurally wrong capsule with MALFORMED (extra member, legacy v2 shape)', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const env = sealRequest(sandboxDb)
    expect(await openServiceRpc(hostDb, { ...env, extra: 1 }, { localDeviceId: HOST_DEVICE })).toMatchObject({
      ok: false,
      code: SealedRpcErrorCode.MALFORMED,
    })
    const legacy = {
      capsule_type: 'sealed_service_rpc_v1',
      envelope_type: 'sealed_service_rpc_v1',
      schema_version: 2,
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      sender_ephemeral_x25519_pub_b64: 'AAAA',
      salt_b64: 'AAAA',
      nonce_b64: 'AAAA',
      ciphertext_b64: 'AAAA',
    }
    expect(await openServiceRpc(hostDb, legacy, { localDeviceId: HOST_DEVICE })).toMatchObject({
      ok: false,
      code: SealedRpcErrorCode.MALFORMED,
    })
  })

  it('signed but sealed to another KEM key: DECRYPT_FAILED, after the replay claim', async () => {
    const { sandboxDb, hostDb } = makeServiceRpcV3Pair()
    const stranger = makeStrangerKeys()
    repinPeerKemKeys(sandboxDb, PAIR_HID, { kem_kid: stranger.kem_kid, kem_keys: stranger.kem_keys })
    const env = sealRequest(sandboxDb)
    expect(await openServiceRpc(hostDb, env, { localDeviceId: HOST_DEVICE })).toMatchObject({
      ok: false,
      code: SealedRpcErrorCode.DECRYPT_FAILED,
    })
  })

  it('a ledger that is not open is reported as vault locked (never as a missing handshake)', async () => {
    const { sandboxDb } = makeServiceRpcV3Pair()
    const r = await openServiceRpc(null, sealRequest(sandboxDb), { localDeviceId: HOST_DEVICE })
    expect(r).toMatchObject({ ok: false, code: SealedRpcErrorCode.VAULT_LOCKED })
    const s = sealServiceRpc(null, {
      handshake_id: PAIR_HID,
      sender_device_id: SANDBOX_DEVICE,
      receiver_device_id: HOST_DEVICE,
      purpose: 'host_ai_request',
      plaintextJson: hostAiRequestInner('req-locked'),
    })
    expect(s).toMatchObject({ ok: false, code: SealedRpcErrorCode.VAULT_LOCKED })
  })
})

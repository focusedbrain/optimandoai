import { describe, test, expect } from 'vitest';
import { validateInput } from '../src/pipeline.js';
import { SEALED_SERVICE_RPC_CAPSULE_TYPE, SEALED_SERVICE_RPC_SCHEMA_VERSION } from '../src/sealedServiceRpcConstants.js';

const b64u = (n: number, fill: number) => Buffer.alloc(n, fill).toString('base64url');

/** Structurally a sealed service RPC v3 envelope (the relay sees structure only, never opens it). */
function minimalSealedCapsule(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    capsule_type: SEALED_SERVICE_RPC_CAPSULE_TYPE,
    envelope_type: SEALED_SERVICE_RPC_CAPSULE_TYPE,
    schema_version: SEALED_SERVICE_RPC_SCHEMA_VERSION,
    handshake_id: 'hs-sealed-val',
    sender_device_id: 'dev-host',
    receiver_device_id: 'dev-sand',
    message_id: b64u(16, 7),
    expires_at: Date.now() + 600_000,
    purpose: 'host_ai_request',
    kem: { suite: 'WR-KEM-X25519-MLKEM768-HKDFSHA256-AES256GCM-v1', rkid: 'kid', epk: b64u(32, 1), ct: b64u(1088, 2) },
    nonce: b64u(12, 3),
    ct: b64u(64, 4),
    sig_suite: 'WR-SIG-ED25519-MLDSA65-v1',
    sig_kid: 'sigkid',
    sig: { ed25519: b64u(64, 5), mldsa65: b64u(3309, 6) },
    ...overrides,
  });
}

function validate(body: string) {
  return validateInput(
    { body, mime_type: 'application/json', headers: { 'content-type': 'application/json' } },
    'coordination_service',
  );
}

describe('sealed service RPC v3 coordination validation', () => {
  test('the type string is sealed_service_rpc, schema 3', () => {
    expect(SEALED_SERVICE_RPC_CAPSULE_TYPE).toBe('sealed_service_rpc');
    expect(SEALED_SERVICE_RPC_SCHEMA_VERSION).toBe(3);
  });

  test('validateInput accepts an opaque v3 envelope without handshake hash fields', () => {
    expect(validate(minimalSealedCapsule()).success).toBe(true);
  });

  test('a v3 envelope is far below the relay size limits (~6.3 KB plus payload)', () => {
    expect(Buffer.byteLength(minimalSealedCapsule(), 'utf8')).toBeLessThan(8 * 1024);
  });

  test('the largest sealed message (6 MiB plaintext, as Host AI and mail delivery cap it) passes the relay validator', () => {
    const plaintextBytes = 6 * 1024 * 1024;
    const body = minimalSealedCapsule({ ct: b64u(plaintextBytes + 16, 9) });
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThan(10 * 1024 * 1024);
    expect(validate(body).success).toBe(true);
  });

  test.each(['ct', 'sig', 'kem', 'message_id', 'expires_at', 'purpose', 'nonce', 'sig_kid'])('rejects a missing %s', (field) => {
    const body = JSON.parse(minimalSealedCapsule()) as Record<string, unknown>;
    delete body[field];
    expect(validate(JSON.stringify(body)).success).toBe(false);
  });

  test('rejects schema_version other than 3 (v1/v2 envelopes are gone)', () => {
    expect(validate(minimalSealedCapsule({ schema_version: 2 })).success).toBe(false);
    expect(validate(minimalSealedCapsule({ schema_version: 1 })).success).toBe(false);
  });

  test('rejects the retired sealed_service_rpc_v1 type', () => {
    expect(
      validate(minimalSealedCapsule({ capsule_type: 'sealed_service_rpc_v1', envelope_type: 'sealed_service_rpc_v1' })).success,
    ).toBe(false);
  });

  test('rejects envelope_type mismatch', () => {
    expect(validate(minimalSealedCapsule({ envelope_type: 'wrong' })).success).toBe(false);
  });
});

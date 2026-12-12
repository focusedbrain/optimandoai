/**
 * Shared opaque sealed service-RPC capsule marker (sealed service RPC v3, crypto design 3.5).
 *
 * Single type on the wire — relay and egress classifiers see ONLY this string;
 * inner service-RPC types live inside E2E ciphertext (see sealedServiceRpc in app).
 * The capsule IS the signed v3 envelope; `envelope_type` carries the same string and
 * `schema_version` is 3.
 *
 * Keep in sync with:
 *   - packages/coordination-service/src/server.ts RELAY_ALLOWED_TYPES
 *   - apps/electron-vite-project/electron/main/handshake/p2pTransport.ts
 *   - sandboxEgressClassification SANDBOX_OUTBOUND_ALLOWED_TYPES (sandbox may emit)
 */

export const SEALED_SERVICE_RPC_CAPSULE_TYPE = 'sealed_service_rpc' as const;

/** The only schema_version a sealed service-RPC capsule may carry. */
export const SEALED_SERVICE_RPC_SCHEMA_VERSION = 3 as const;

export type SealedServiceRpcCapsuleType = typeof SEALED_SERVICE_RPC_CAPSULE_TYPE;

/**
 * BEAP message package v3 (qBEAP / pBEAP): structural recognition for relays and ingestion.
 *
 * Relays hold no keys; they check the shape, find the handshake for routing and read the one
 * cleartext routing fact (qBEAP header.purpose, for the sandbox-clone entitlement gate). The
 * signature and the seal are checked by the receiving desktop (electron main beap/beapV3.ts).
 *
 * Transport wrapper members the sender's relay client adds next to the package (not signed, checked
 * here and stripped by the receiver before verification): `handshake_id` (must equal the package's
 * own handshake), `sender_device_id`.
 */

export const BEAP_V3_TRANSPORT_MEMBERS = ['handshake_id', 'sender_device_id'] as const;

const QBEAP_MEMBERS = ['header', 'payload', 'artefacts', 'inner', 'sig_suite', 'sig_kid', 'sig'];
const QBEAP_OPTIONAL = ['poae', ...BEAP_V3_TRANSPORT_MEMBERS];
const PBEAP_MEMBERS = ['header', 'payload', 'artefacts', 'sig_suite', 'sig_kid', 'sig'];
const PBEAP_OPTIONAL = [...BEAP_V3_TRANSPORT_MEMBERS];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function exactMembers(o: Record<string, unknown>, required: readonly string[], optional: readonly string[]): string | null {
  for (const k of required) if (!(k in o)) return `missing member: ${k}`;
  for (const k of Object.keys(o)) if (!required.includes(k) && !optional.includes(k)) return `unexpected member: ${k}`;
  return null;
}

function nonEmpty(v: unknown, max = 200): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max;
}

/** True when the object claims to be a v3 BEAP package (header.version 3, qBEAP or pBEAP). */
export function isBeapV3Package(obj: unknown): boolean {
  if (!isPlainObject(obj)) return false;
  const h = (obj as Record<string, unknown>).header;
  return isPlainObject(h) && h.version === 3 && (h.encoding === 'qBEAP' || h.encoding === 'pBEAP');
}

/** The handshake a v3 package belongs to (qBEAP header.handshake_id; pBEAP handshake signer), if any. */
export function beapV3HandshakeId(obj: Record<string, unknown>): string | undefined {
  const h = obj.header as Record<string, unknown> | undefined;
  if (!isPlainObject(h)) return undefined;
  if (h.encoding === 'qBEAP') return nonEmpty(h.handshake_id) ? h.handshake_id.trim() : undefined;
  const s = h.signer;
  if (isPlainObject(s) && s.kind === 'handshake' && nonEmpty(s.handshake_id)) return s.handshake_id.trim();
  return undefined;
}

/** True for a qBEAP v3 package whose signed header marks it as a sandbox clone. */
export function isBeapV3SandboxClone(obj: Record<string, unknown>): boolean {
  const h = obj.header as Record<string, unknown> | undefined;
  return isPlainObject(h) && h.encoding === 'qBEAP' && h.purpose === 'sandbox_clone';
}

/** Structural check. Returns null when the shape is acceptable, else a reason. */
export function checkBeapV3Structure(obj: Record<string, unknown>): string | null {
  if (!isBeapV3Package(obj)) return 'not a BEAP v3 package';
  const h = obj.header as Record<string, unknown>;
  const q = h.encoding === 'qBEAP';
  const m = q ? exactMembers(obj, QBEAP_MEMBERS, QBEAP_OPTIONAL) : exactMembers(obj, PBEAP_MEMBERS, PBEAP_OPTIONAL);
  if (m) return m;
  if (!nonEmpty(h.package_id, 64)) return 'header.package_id';
  if (typeof h.created_at !== 'number' || !Number.isSafeInteger(h.created_at) || h.created_at < 0) return 'header.created_at';
  if (!nonEmpty(obj.sig_suite) || !nonEmpty(obj.sig_kid, 64) || !isPlainObject(obj.sig)) return 'signature members';
  if (!isPlainObject(obj.payload) || !Array.isArray(obj.artefacts)) return 'payload / artefacts';
  if (q) {
    if (!nonEmpty(h.handshake_id)) return 'header.handshake_id';
    if (h.purpose !== 'message' && h.purpose !== 'sandbox_clone') return 'header.purpose';
    if (!isPlainObject(h.kem)) return 'header.kem';
    if (!Array.isArray((obj.payload as Record<string, unknown>).chunks)) return 'payload.chunks';
    if (!isPlainObject(obj.inner)) return 'inner';
  } else {
    if (!isPlainObject(h.signer)) return 'header.signer';
    if (typeof (obj.payload as Record<string, unknown>).text !== 'string') return 'payload.text';
  }
  const id = beapV3HandshakeId(obj);
  if ('handshake_id' in obj && obj.handshake_id !== id) return 'transport handshake_id does not match the package';
  if ('sender_device_id' in obj && !nonEmpty(obj.sender_device_id)) return 'sender_device_id';
  return null;
}

/** The package without the transport wrapper members (what the signature covers). */
export function stripBeapV3TransportMembers(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...obj };
  for (const k of BEAP_V3_TRANSPORT_MEMBERS) delete out[k];
  return out;
}

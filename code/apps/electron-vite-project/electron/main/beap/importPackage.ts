/**
 * beap.importPackage (crypto-design section 6, step 10): a BEAP package file or pasted package JSON
 * goes to the one desktop receiver (processBeapPackageInline), which verifies it against the pinned
 * peer key, opens it and writes the inbox row, or stores it in quarantine.
 *
 * Renderers and the extension never decrypt or verify a package themselves.
 */
import { beapV3HandshakeId, isBeapV3Package } from '@repo/ingestion-core'
import { processBeapPackageInline } from '../email/beapEmailIngestion'
import type { SSOSession } from '../handshake/types'
import { MAX_WIRE_BYTES } from './beapV3'

export interface ImportBeapPackageResult {
  success: boolean
  rowId?: string
  quarantined?: boolean
  code?: string
  error?: string
  handshakeId?: string
}

/** Handshake a package names: v3 header (or pBEAP handshake signer); legacy top level / receiver binding. */
export function importHandshakeId(parsed: Record<string, unknown>): string | null {
  if (isBeapV3Package(parsed)) return beapV3HandshakeId(parsed) ?? null
  if (typeof parsed.handshake_id === 'string' && parsed.handshake_id.trim()) return parsed.handshake_id.trim()
  const h = parsed.header as Record<string, unknown> | undefined
  const rb = h?.receiver_binding as Record<string, unknown> | undefined
  if (typeof rb?.handshake_id === 'string' && rb.handshake_id.trim()) return rb.handshake_id.trim()
  return null
}

export async function importBeapPackage(
  db: any,
  packageJson: unknown,
  opts: { session?: SSOSession | null; source?: string } = {},
): Promise<ImportBeapPackageResult> {
  if (!db) return { success: false, code: 'DB_UNAVAILABLE', error: 'Database unavailable. Please log in first.' }
  if (typeof packageJson !== 'string' || !packageJson.trim()) {
    return { success: false, code: 'INVALID_PARAMS', error: 'Invalid package: expected a non-empty string' }
  }
  if (Buffer.byteLength(packageJson, 'utf8') > MAX_WIRE_BYTES) {
    return { success: false, code: 'BEAP_LIMIT', error: 'Package too large' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(packageJson)
  } catch {
    return { success: false, code: 'INVALID_PACKAGE', error: 'The file is not a BEAP package (invalid JSON)' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { success: false, code: 'INVALID_PACKAGE', error: 'The file is not a BEAP package' }
  }
  const handshakeId = importHandshakeId(parsed as Record<string, unknown>)
  if (!handshakeId) {
    return { success: false, code: 'NO_HANDSHAKE', error: 'The package names no handshake this device knows' }
  }
  const r = await processBeapPackageInline(db, packageJson, handshakeId, {
    session: opts.session ?? null,
    sourceType: 'p2p',
    receivedAt: new Date().toISOString(),
    transportFolder: 'file_import',
  })
  if (r.outcome === 'inbox') return { success: true, rowId: r.rowId, handshakeId }
  if (r.outcome === 'quarantine') {
    return {
      success: true,
      quarantined: true,
      handshakeId,
      error: r.error ?? 'The package could not be verified and was quarantined.',
    }
  }
  return { success: false, handshakeId, code: r.reasonCode, error: r.error ?? 'Processing failed' }
}

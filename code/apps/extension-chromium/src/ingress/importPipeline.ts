/**
 * Import Pipeline
 *
 * Imports BEAP packages (file, paste, download) by handing the raw package to desktop main
 * (`beap.importPackage`). Main verifies the signature against the pinned peer key, opens the
 * package and writes the inbox row (crypto-design section 6, step 10). The extension no longer
 * decrypts or verifies anything; the old Stage-5 sandbox receive path is retired.
 *
 * @version 2.0.0
 */

import type {
  IngressSource,
  RawEnvelopeData,
  RawCapsuleRef,
  ImportResult,
  ValidationResult,
  EmailCandidate
} from './types'
import { useBeapInboxStore } from '../beap-messages/useBeapInboxStore'
import { useWRGuardStore } from '../wrguard'
import { importBeapPackage } from '../handshake/handshakeRpc'

// =============================================================================
// Minimal Validation (NO parsing)
// =============================================================================

/**
 * BEAP insert text header pattern (minimal check only)
 */
const BEAP_INSERT_PATTERN = /^📦\s*BEAP|^\[BEAP\]|^BEAP™|^---\s*beap/i

/**
 * BEAP package file signature (minimal check)
 * Includes header (qBEAP/pBEAP), envelope, beap
 */
// Any JSON object: main checks the structure (v3 members may come in any order).
const BEAP_FILE_SIGNATURE = /^\{/

/**
 * Validate import payload with minimal parsing
 * Only checks format, does NOT parse content
 */
export function validateImportPayload(
  rawData: string,
  source: IngressSource
): ValidationResult {
  if (!rawData || rawData.trim().length === 0) {
    return {
      valid: false,
      error: 'Empty payload'
    }
  }
  
  const trimmed = rawData.trim()
  
  // Check for BEAP insert text format (messenger)
  if (BEAP_INSERT_PATTERN.test(trimmed)) {
    return {
      valid: true,
      formatHint: 'beap-insert',
      envelopeHint: extractEnvelopeHint(trimmed),
      capsuleHint: extractCapsuleHint(trimmed)
    }
  }
  
  // Check for BEAP package JSON format (file/download)
  if (BEAP_FILE_SIGNATURE.test(trimmed)) {
    return {
      valid: true,
      formatHint: 'beap-package',
      envelopeHint: extractEnvelopeHint(trimmed),
      capsuleHint: extractCapsuleHint(trimmed)
    }
  }
  
  // For email, be more lenient - accept if it has any BEAP markers
  if (source === 'email') {
    if (trimmed.toLowerCase().includes('beap') || trimmed.includes('📦')) {
      return {
        valid: true,
        formatHint: 'unknown',
        envelopeHint: extractEnvelopeHint(trimmed),
        capsuleHint: extractCapsuleHint(trimmed)
      }
    }
  }
  
  return {
    valid: false,
    error: 'Content does not appear to be a valid BEAP package'
  }
}

/**
 * Extract envelope hints WITHOUT full parsing
 */
function extractEnvelopeHint(rawData: string): Partial<RawEnvelopeData> {
  const hints: Partial<RawEnvelopeData> = {
    signatureStatus: 'unknown'
  }
  
  // Try to extract envelope ID if visible
  const envelopeIdMatch = rawData.match(/"envelopeId":\s*"([^"]+)"/i)
  if (envelopeIdMatch) {
    hints.envelopeId = envelopeIdMatch[1]
  }
  
  // Try to extract fingerprint if visible
  const fingerprintMatch = rawData.match(/"senderFingerprint":\s*"([^"]+)"/i)
    || rawData.match(/fingerprint[:\s]+([A-F0-9]{8,})/i)
  if (fingerprintMatch) {
    hints.senderFingerprint = fingerprintMatch[1]
  }
  
  // Check for signature presence
  if (rawData.includes('"signature"') || rawData.includes('Signature:')) {
    hints.signatureStatus = 'present'
  }
  
  return hints
}

/**
 * Extract capsule hints WITHOUT full parsing
 */
function extractCapsuleHint(rawData: string): Partial<RawCapsuleRef> {
  const hints: Partial<RawCapsuleRef> = {}
  
  // Try to extract capsule ID if visible
  const capsuleIdMatch = rawData.match(/"capsuleId":\s*"([^"]+)"/i)
  if (capsuleIdMatch) {
    hints.capsuleId = capsuleIdMatch[1]
  }
  
  // Try to extract title/subject hint
  const titleMatch = rawData.match(/"title":\s*"([^"]+)"/i)
    || rawData.match(/Subject:\s*(.+)/i)
  if (titleMatch) {
    hints.titleHint = titleMatch[1].substring(0, 100)
  }
  
  // Count attachment hints
  const attachmentMatches = rawData.match(/"attachments":\s*\[/gi)
  if (attachmentMatches) {
    // Try to count items
    const countMatch = rawData.match(/"attachments":\s*\[([\s\S]*?)\]/i)
    if (countMatch) {
      const commaCount = (countMatch[1].match(/},/g) || []).length
      hints.attachmentCountHint = commaCount + (countMatch[1].includes('{') ? 1 : 0)
    }
  }
  
  return hints
}

// =============================================================================
// Core Import Function
// =============================================================================

/**
 * Import a BEAP package from any source through desktop main. On success the inbox store is
 * refreshed from main's sealed rows. A package that fails verification is stored in quarantine by
 * main and reported here as a failure.
 */
export async function importBeapMessage(
  rawData: string,
  source: IngressSource,
  _options?: {
    emailProviderId?: string
    emailSender?: string
    originalFilename?: string
    mimeType?: string
  }
): Promise<ImportResult> {
  const validation = validateImportPayload(rawData, source)
  if (!validation.valid) {
    return { success: false, error: validation.error || 'Invalid payload' }
  }
  try {
    const r = await importBeapPackage(rawData.trim(), source)
    if (!r.success) {
      return { success: false, error: r.error || 'Import failed' }
    }
    if (r.quarantined) {
      return { success: false, error: r.error || 'The package could not be verified and was quarantined.' }
    }
    try {
      await useBeapInboxStore.getState().refreshFromMain({ kind: 'replace' })
    } catch {
      /* inbox refreshes on the next push or poll */
    }
    return { success: true, messageId: r.rowId }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Import failed' }
  }
}

// =============================================================================
// Email Import
// =============================================================================

/**
 * Check if email import is available
 */
export function isEmailImportAvailable(): { available: boolean; reason?: string } {
  const { getConnectedProviders } = useWRGuardStore.getState()
  const providers = getConnectedProviders()
  if (providers.length === 0) {
    return {
      available: false,
      reason: 'No email provider connected. Configure providers in WRGuard.'
    }
  }
  return { available: true }
}

/**
 * Email candidates: BEAP mail is received by the desktop mail sync, not picked here.
 */
export async function getEmailCandidates(_providerId: string): Promise<EmailCandidate[]> {
  return []
}

/**
 * Import from email: the desktop mail sync receives BEAP mail (.beap attachments) itself.
 */
export async function importFromEmail(
  _emailId: string,
  _providerId: string,
  _sender: string,
  _subject: string
): Promise<ImportResult> {
  return {
    success: false,
    error: 'BEAP mail is received by the desktop mail sync. Save the .beap attachment and use file import instead.'
  }
}

// =============================================================================
// Messenger Import
// =============================================================================

/**
 * Import from messenger paste (the pasted text must be the package JSON).
 */
export async function importFromMessenger(pastedText: string): Promise<ImportResult> {
  return importBeapMessage(pastedText, 'messenger')
}

// =============================================================================
// Download/File Import
// =============================================================================

/** Progress phases during file import. */
export type ImportFileProgressPhase = 'importing' | 'verifying'

/**
 * Import a .beap file: read it and hand it to desktop main, which verifies and stores it.
 */
export async function importFromFile(
  file: File,
  options?: { onProgress?: (phase: ImportFileProgressPhase) => void }
): Promise<ImportResult> {
  try {
    options?.onProgress?.('importing')
    const rawData = await file.text()
    options?.onProgress?.('verifying')
    return await importBeapMessage(rawData, 'download', { originalFilename: file.name, mimeType: file.type })
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Failed to read file' }
  }
}

/**
 * Standard vault open screen: a device key that is missing or cannot be unwrapped on this device
 * leads to the recovery-key field, or (without a recovery copy) to one plain sentence. Never to a
 * technical error text or error code.
 */
import { describe, expect, it } from 'vitest'
import { VAULT_TEXT, standardOpenView } from '../vaultKindsUI'

describe('standard vault open view', () => {
  it('shows the open button when the device key is usable', () => {
    expect(standardOpenView({ needs_recovery_key: false, has_recovery_key: true })).toBe('open')
    expect(standardOpenView({ needs_recovery_key: false, has_recovery_key: false })).toBe('open')
  })

  it('no usable device key, recovery copy present: recovery-key field', () => {
    expect(standardOpenView({ needs_recovery_key: true, has_recovery_key: true })).toBe('recovery')
    // The list said the key was usable but opening found it unusable (code ERR_VAULT_DEVICE_COPY_MISSING).
    expect(standardOpenView({ needs_recovery_key: false, has_recovery_key: true }, 'recovery')).toBe('recovery')
  })

  it('no usable device key, no recovery copy: cannot be opened here', () => {
    expect(standardOpenView({ needs_recovery_key: true, has_recovery_key: false })).toBe('cannotOpen')
    // Opening found it unusable (code ERR_VAULT_CANNOT_OPEN_HERE).
    expect(standardOpenView({ needs_recovery_key: false, has_recovery_key: false }, 'cannotOpen')).toBe('cannotOpen')
  })

  it('the sentences are plain: one sentence, no error code, no technical text', () => {
    for (const text of [VAULT_TEXT.needsRecovery, VAULT_TEXT.cannotOpenHere]) {
      expect(text).not.toMatch(/ERR_|CORRUPT|unwrap|\.devkey|safeStorage/i)
      expect(text.match(/\.\s/g)).toBeNull()
    }
    expect(VAULT_TEXT.needsRecovery).toContain('no usable key on this device')
    expect(VAULT_TEXT.cannotOpenHere).toBe('This vault cannot be opened on this device any more.')
  })
})

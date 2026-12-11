/**
 * Item E — a handshake whose context sync waits for the vault shows
 * "Waiting for vault unlock" with an unlock action, not only a passive note.
 */
import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import SecureContextSyncPendingBanner from '../SecureContextSyncPendingBanner'
import VaultUnlockInline, { isHandshakeWaitingForVaultUnlock } from '../VaultUnlockInline'

describe('isHandshakeWaitingForVaultUnlock', () => {
  it('true only for a pending context sync on ACCEPTED/ACTIVE with the vault locked', () => {
    expect(isHandshakeWaitingForVaultUnlock({ state: 'ACCEPTED', context_sync_pending: true }, false)).toBe(true)
    expect(isHandshakeWaitingForVaultUnlock({ state: 'ACTIVE', context_sync_pending: true }, false)).toBe(true)
    expect(isHandshakeWaitingForVaultUnlock({ state: 'ACCEPTED', context_sync_pending: true }, true)).toBe(false)
    expect(isHandshakeWaitingForVaultUnlock({ state: 'ACCEPTED', context_sync_pending: false }, false)).toBe(false)
    expect(isHandshakeWaitingForVaultUnlock({ state: 'PENDING_ACCEPT', context_sync_pending: true }, false)).toBe(false)
    // Unknown vault status is not reported as locked.
    expect(isHandshakeWaitingForVaultUnlock({ state: 'ACCEPTED', context_sync_pending: true }, undefined)).toBe(false)
  })
})

describe('SecureContextSyncPendingBanner', () => {
  it('vault locked: title "Waiting for vault unlock" and an unlock action', () => {
    const html = renderToStaticMarkup(<SecureContextSyncPendingBanner handshakeId="hs-1" vaultUnlocked={false} />)
    expect(html).toContain('Waiting for vault unlock')
    expect(html).toContain('waits until the vault on this device is unlocked')
    expect(html).toContain('data-testid="vault-unlock-inline-button"')
    expect(html).toContain('Unlock vault')
    expect(html).not.toContain('Use the vault banner above')
  })

  it('vault unlocked: no vault wording and no unlock action', () => {
    const html = renderToStaticMarkup(<SecureContextSyncPendingBanner handshakeId="hs-1" vaultUnlocked={true} />)
    expect(html).toContain('Secure action pending')
    expect(html).not.toContain('Waiting for vault unlock')
    expect(html).not.toContain('vault-unlock-inline')
  })

  it('relay identity incomplete keeps its own text', () => {
    const html = renderToStaticMarkup(
      <SecureContextSyncPendingBanner handshakeId="hs-1" vaultUnlocked={true} samePrincipal internalCoordinationIdentityComplete={false} />,
    )
    expect(html).toContain('Internal handshake routing is still finishing setup')
  })
})

describe('VaultUnlockInline', () => {
  it('renders a closed unlock button by default (form opens on click)', () => {
    const html = renderToStaticMarkup(<VaultUnlockInline />)
    expect(html).toContain('data-testid="vault-unlock-inline-button"')
    expect(html).not.toContain('<form')
  })
})

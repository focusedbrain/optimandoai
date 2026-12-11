/**
 * VaultUnlockInline — an "Unlock vault" action that opens the inner vault in place.
 *
 * Used where a handshake step waits for the vault (context sync deferred with
 * context_sync_pending while the vault is locked). Same IPC and the same vault
 * kinds as the inbox placeholder row for capsules held with pending_reason_code
 * inner_vault_locked (EmailInboxView PendingInboxRow): a standard vault opens with
 * this device's key, a protected one asks for its password, a vault without a key
 * on this device points to its recovery key.
 */

import { useState, type FormEvent, type MouseEvent } from 'react'

type UnlockMode = 'password' | 'standard' | 'recovery' | 'cannotOpen'

type VaultBridge = {
  getVaultStatus?: () => Promise<{
    vaultId?: string | null
    vaultKind?: string
    needsRecoveryKey?: boolean
    hasRecoveryKey?: boolean
  } | null>
  openStandardVault?: (vaultId?: string) => Promise<{ success?: boolean; error?: string; code?: string }>
  unlockVaultWithPassword?: (password: string, vaultId?: string) => Promise<{ success?: boolean; error?: string; code?: string }>
}

function bridge(): VaultBridge | undefined {
  return (window as unknown as { handshakeView?: VaultBridge }).handshakeView
}

export default function VaultUnlockInline({
  onUnlocked,
  label = 'Unlock vault',
}: {
  onUnlocked?: () => void
  label?: string
}) {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<UnlockMode>('password')
  const [vaultId, setVaultId] = useState<string | undefined>(undefined)
  const [password, setPassword] = useState('')
  const [state, setState] = useState<'idle' | 'unlocking' | 'error'>('idle')
  const [error, setError] = useState<string | null>(null)

  const onOpen = async (e: MouseEvent) => {
    e.stopPropagation()
    if (open) {
      setOpen(false)
      return
    }
    setError(null)
    setState('idle')
    try {
      const status = await bridge()?.getVaultStatus?.()
      setVaultId(status?.vaultId ?? undefined)
      if (status?.vaultKind === 'standard') {
        setMode(status.needsRecoveryKey ? (status.hasRecoveryKey ? 'recovery' : 'cannotOpen') : 'standard')
      } else setMode('password')
    } catch {
      setMode('password')
    }
    setOpen(true)
  }

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (mode === 'recovery' || mode === 'cannotOpen') return
    if (mode === 'password' && !password.trim()) return
    const b = bridge()
    const run = mode === 'standard' ? b?.openStandardVault : b?.unlockVaultWithPassword
    if (!run) {
      setError('Vault unlock is not available in this window. Open the vault from the top bar.')
      setState('error')
      return
    }
    setState('unlocking')
    try {
      const result =
        mode === 'standard' ? await b!.openStandardVault!(vaultId) : await b!.unlockVaultWithPassword!(password, vaultId)
      if (result?.success) {
        setPassword('')
        setOpen(false)
        setState('idle')
        setError(null)
        try {
          window.dispatchEvent(new Event('vault-status-changed'))
        } catch {
          /* non-DOM host */
        }
        onUnlocked?.()
      } else if (result?.code === 'ERR_VAULT_DEVICE_COPY_MISSING' || result?.code === 'ERR_VAULT_CANNOT_OPEN_HERE') {
        setMode(result.code === 'ERR_VAULT_DEVICE_COPY_MISSING' ? 'recovery' : 'cannotOpen')
        setState('idle')
      } else {
        setError(
          mode === 'standard'
            ? (result?.error ?? 'The vault could not be opened.')
            : 'Incorrect password — try again.',
        )
        setState('error')
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'The vault could not be opened.')
      setState('error')
    }
  }

  return (
    <div data-testid="vault-unlock-inline" onClick={(e) => e.stopPropagation()} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <button
        type="button"
        data-testid="vault-unlock-inline-button"
        onClick={(e) => void onOpen(e)}
        style={{
          alignSelf: 'flex-start',
          padding: '5px 10px',
          fontSize: 11,
          fontWeight: 600,
          borderRadius: 6,
          border: '1px solid rgba(99,102,241,0.5)',
          background: 'rgba(99,102,241,0.15)',
          color: '#a5b4fc',
          cursor: 'pointer',
        }}
      >
        🔒 {label}
      </button>
      {open && (
        <form onSubmit={(e) => void onSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {mode === 'recovery' && (
            <span style={{ fontSize: 11, color: 'var(--color-text-muted, #94a3b8)' }}>
              This vault has no usable key on this device for this account, so open it with its recovery key in the vault window.
            </span>
          )}
          {mode === 'cannotOpen' && (
            <span style={{ fontSize: 11, color: 'var(--color-text-muted, #94a3b8)' }}>
              This vault cannot be opened on this device any more.
            </span>
          )}
          {mode === 'password' && (
            <input
              type="password"
              placeholder="Vault password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value)
                setState('idle')
              }}
              autoFocus
              style={{
                fontSize: 12,
                padding: '6px 8px',
                borderRadius: 6,
                border: `1px solid ${state === 'error' ? '#ef4444' : 'rgba(255,255,255,0.15)'}`,
                background: 'rgba(255,255,255,0.05)',
                color: 'var(--color-text, #e2e8f0)',
                outline: 'none',
              }}
            />
          )}
          {state === 'error' && error && <span style={{ fontSize: 10, color: '#ef4444' }}>{error}</span>}
          {mode !== 'recovery' && mode !== 'cannotOpen' && (
            <button
              type="submit"
              disabled={state === 'unlocking' || (mode === 'password' && !password.trim())}
              style={{
                alignSelf: 'flex-start',
                fontSize: 11,
                fontWeight: 600,
                padding: '5px 10px',
                borderRadius: 6,
                border: 'none',
                background: state === 'unlocking' ? 'rgba(99,102,241,0.5)' : '#6366f1',
                color: '#ffffff',
                cursor: state === 'unlocking' ? 'wait' : 'pointer',
              }}
            >
              {state === 'unlocking' ? 'Opening…' : mode === 'standard' ? 'Open vault' : 'Unlock vault'}
            </button>
          )}
        </form>
      )}
    </div>
  )
}

/**
 * A handshake waits for the vault on this device when its context sync was
 * deferred (context_sync_pending) and the vault is locked.
 */
export function isHandshakeWaitingForVaultUnlock(
  record: { state: string; context_sync_pending?: boolean | null },
  vaultUnlocked: boolean | null | undefined,
): boolean {
  return (
    record.context_sync_pending === true &&
    (record.state === 'ACCEPTED' || record.state === 'ACTIVE') &&
    vaultUnlocked === false
  )
}

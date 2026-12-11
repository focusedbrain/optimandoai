/**
 * EmailProvidersSection
 * 
 * Configure email providers for BEAP message dispatch and receipt.
 * MIRRORS the Connect Email section in BEAP Messages Draft.
 * Uses the same shared email account state from the sidepanel.
 * 
 * @version 2.0.0
 */

import { ExternalMailParkedNotice, isExternalMailParked } from '../../shared/email/ExternalMailParkedNotice'
import React from 'react'
import { pickDefaultEmailAccountRowId } from '../../shared/email/pickDefaultAccountRow'
import {
  IngestionTopologyExplainer,
  type IngestionTopologyStatus,
} from './IngestionTopologyExplainer'

function providerDisplayLabel(provider: EmailAccount['provider']): string {
  switch (provider) {
    case 'microsoft365':
      return 'Microsoft 365'
    case 'gmail':
      return 'Gmail'
    case 'zoho':
      return 'Zoho'
    default:
      return 'IMAP'
  }
}

/**
 * UX-2b D4 — topology-aware sync-mode badge per account row.
 *
 * Single-machine (no ingestionStatus or OK_SINGLE_MACHINE): unchanged.
 * Host delegated (PAUSED_HOST_DELEGATED, thisNodeRole=host): "Outbound only"
 * Sandbox node (thisNodeRole=sandbox): "Inbound (read-only)"
 */
function RemoteSyncBadge({
  provider,
  processingPaused,
  ingestionStatus,
  isSandbox = false,
}: {
  provider: EmailAccount['provider']
  processingPaused?: boolean
  ingestionStatus?: IngestionTopologyStatus | null
  /** Fallback when ingestionStatus is omitted (e.g. WRGuard workspace). */
  isSandbox?: boolean
}) {
  if (processingPaused) {
    return (
      <span
        style={{
          fontSize: 11,
          fontWeight: 700,
          color: '#b45309',
          letterSpacing: 0.2,
        }}
        title="Mail sync is paused — the account stays connected; click Resume to fetch mail again."
      >
        ⏸ Sync paused
      </span>
    )
  }

  // Topology-aware overrides for OAuth providers (A2 split participants).
  if (provider === 'microsoft365' || provider === 'gmail' || provider === 'zoho') {
    const isHostDelegated =
      ingestionStatus?.code === 'PAUSED_HOST_DELEGATED' && ingestionStatus?.thisNodeRole === 'host'
    const isSandboxNode = isSandbox || ingestionStatus?.thisNodeRole === 'sandbox'

    if (isHostDelegated) {
      return (
        <span
          style={{
            fontSize: 11,
            fontWeight: 700,
            color: 'var(--text-primary, #0369a1)',
            letterSpacing: 0.2,
          }}
          title="Inbound mail is fetched on your sandbox device"
        >
          Outbound only
        </span>
      )
    }

    if (isSandboxNode) {
      return (
        <span
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: 'var(--text-secondary, #0f766e)',
            letterSpacing: 0.2,
          }}
          title="Read-only depackaging on this device — results go to the host inbox; Inbox Clone lists cloned BEAP only."
        >
          Headless ingestion
        </span>
      )
    }

    return (
      <span
        style={{
          fontSize: 11,
          fontWeight: 600,
          color: '#15803d',
          letterSpacing: 0.2,
        }}
        title="Host device: can mirror local delete, archive, and sorting to this provider when Smart Sync is enabled for the account."
      >
        🟢 Smart Sync
      </span>
    )
  }

  return (
    <span
      style={{
        fontSize: 11,
        fontWeight: 600,
        color: '#0f766e',
        letterSpacing: 0.2,
      }}
      title="IMAP: fetch mail and classify locally on this device. Does not move folders on the mail server (host-only Smart Sync for OAuth accounts)."
    >
      🟢 Pull & Classify
    </span>
  )
}

// Email account type matching sidepanel state
export interface EmailAccount {
  id: string
  displayName: string
  email: string
  provider: 'gmail' | 'microsoft365' | 'zoho' | 'imap'
  status: 'active' | 'auth_error' | 'error' | 'disabled'
  /** From Electron listAccounts — user paused processing (orthogonal to status). */
  processingPaused?: boolean
  /**
   * Smart Sync master switch (persisted key `deleteFromProviderOnLocalDelete` — host-only UI).
   * Today gates provider trash on local delete; archive/sort mirror is separate (see types.ts).
   */
  deleteFromProviderOnLocalDelete?: boolean
  /** Whether this node can call provider trash APIs (scope + role). */
  originDeleteFromProviderCapable?: boolean
  originDeleteBlockReason?: string
  lastError?: string
}

function pausedRowNoteStyle(isLightTheme: boolean): React.CSSProperties {
  return {
    fontSize: 10,
    marginTop: 6,
    lineHeight: 1.35,
    color: isLightTheme ? '#b45309' : '#fcd34d',
    fontWeight: 500,
  }
}

/** Status dot color + short label for the account row (IMAP auth / sync). */
function accountConnectionBadge(account: EmailAccount): { dot: string; label: string } {
  if (account.status === 'active' && account.processingPaused === true) {
    return {
      dot: '#d97706',
      label: 'Account connected — mail sync is paused (Resume to fetch new mail)',
    }
  }
  switch (account.status) {
    case 'active':
      return { dot: '#22c55e', label: 'Connected' }
    case 'auth_error':
      return {
        dot: '#ef4444',
        label: account.lastError?.trim() ? `Sign-in failed: ${account.lastError}` : 'Sign-in failed — update credentials',
      }
    case 'error':
      return {
        dot: '#eab308',
        label: account.lastError?.trim() ? account.lastError : 'Connection error',
      }
    case 'disabled':
      return { dot: '#64748b', label: 'Disabled' }
    default:
      return { dot: '#94a3b8', label: 'Unknown status' }
  }
}

export interface EmailProvidersSectionProps {
  theme: 'default' | 'dark' | 'professional' | 'standard' | 'pro'
  // Shared email account state from sidepanel
  emailAccounts: EmailAccount[]
  isLoadingEmailAccounts: boolean
  selectedEmailAccountId: string | null
  onConnectEmail: () => void
  onDisconnectEmail: (id: string) => void
  onSelectEmailAccount: (id: string) => void
  /** Opens IMAP/SMTP credential update (e.g. reconnect wizard) — shown when `auth_error` on IMAP rows. */
  onUpdateImapCredentials?: (accountId: string) => void
  /** Pause/resume background mail sync (non-destructive; credentials stay saved). */
  onSetProcessingPaused?: (accountId: string, paused: boolean) => void | Promise<void>
  /** Host-only: toggle Smart Sync (`deleteFromProviderOnLocalDelete` persisted field). */
  onSetDeleteFromProviderOnLocalDelete?: (accountId: string, enabled: boolean) => void | Promise<void>
  /** Load/list/bridge failure — do not present as “no accounts” without context. */
  listAccountsError?: string | null

  /**
   * UX-2b: pre-fetched ingestion topology status from email:getIngestionStatus.
   * Null/omitted = IPC not available in this context or suppressed (single-machine).
   * Drives the IngestionTopologyExplainer.
   */
  ingestionStatus?: IngestionTopologyStatus | null

  /**
   * Effective sandbox role (same signal as App bulk toggle: useOrchestratorMode().isSandbox).
   * When true, Smart Sync toggle is structurally absent — not shown disabled.
   */
  isSandbox?: boolean
}

export const EmailProvidersSection: React.FC<EmailProvidersSectionProps> = ({
  theme,
  emailAccounts,
  isLoadingEmailAccounts,
  selectedEmailAccountId,
  onConnectEmail,
  onDisconnectEmail,
  onSelectEmailAccount,
  onUpdateImapCredentials,
  onSetProcessingPaused,
  onSetDeleteFromProviderOnLocalDelete,
  listAccountsError,
  ingestionStatus,
  isSandbox = false,
}) => {
  // EXTERNAL_MAIL_PARKED: no mail accounts can be connected or used in this build.
  if (isExternalMailParked()) {
    return <ExternalMailParkedNotice theme={theme === 'professional' || theme === 'standard' ? 'light' : 'dark'} style={{ padding: '16px 18px' }} />
  }
  const defaultEmailAccountRowId = pickDefaultEmailAccountRowId(emailAccounts)
  const isLightTheme = theme === 'professional' || theme === 'standard'
  const textColor = isLightTheme ? '#0f172a' : 'white'
  const mutedColor = isLightTheme ? '#64748b' : 'rgba(255,255,255,0.7)'
  const borderColor = isLightTheme ? 'rgba(15,23,42,0.1)' : 'rgba(255,255,255,0.1)'
  
  // =========================================================================
  // Render - Mirrors BEAP Messages Connect Email section exactly
  // =========================================================================
  
  return (
    <div style={{ 
      padding: '16px 18px', 
      borderBottom: `1px solid ${borderColor}`,
        background: isLightTheme ? 'rgba(59,130,246,0.05)' : 'rgba(59,130,246,0.1)'
    }}>
      {/* Header with Connect Email button */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontSize: '16px' }}>🔗</span>
          <span style={{ fontSize: '13px', fontWeight: '600', color: textColor }}>Connected Email Accounts</span>
        </div>
        <button
          type="button"
          onClick={() => {
            console.log('[EmailProvidersSection] Connect Email button clicked')
            onConnectEmail()
          }}
          style={{
            background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
            border: 'none',
            color: 'white',
            borderRadius: '6px',
            padding: '6px 12px',
            fontSize: '11px',
            fontWeight: '600',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: '4px'
          }}
        >
          <span>+</span> Connect Email
        </button>
      </div>

      {listAccountsError && String(listAccountsError).trim() && !isLoadingEmailAccounts ? (
        <div
          style={{
            marginBottom: 12,
            padding: '10px 12px',
            borderRadius: 8,
            fontSize: 12,
            lineHeight: 1.4,
            background: isLightTheme ? 'rgba(220,38,38,0.08)' : 'rgba(248,113,113,0.12)',
            border: `1px solid ${isLightTheme ? 'rgba(220,38,38,0.35)' : 'rgba(248,113,113,0.35)'}`,
            color: isLightTheme ? '#991b1b' : '#fecaca',
          }}
        >
          <strong style={{ display: 'block', marginBottom: 4 }}>Could not refresh accounts</strong>
          {listAccountsError}
        </div>
      ) : null}
      
      {/* Loading State */}
      {isLoadingEmailAccounts ? (
        <div style={{ padding: '12px', textAlign: 'center', opacity: 0.6, fontSize: '12px' }}>
          Loading accounts...
        </div>
      ) : emailAccounts.length === 0 ? (
        /* Empty State */
        <div style={{ 
          padding: '20px', 
          background: isLightTheme ? 'white' : 'rgba(255,255,255,0.05)',
          borderRadius: '8px',
          border: isLightTheme ? '1px dashed rgba(15,23,42,0.2)' : '1px dashed rgba(255,255,255,0.2)',
          textAlign: 'center'
        }}>
          <div style={{ fontSize: '24px', marginBottom: '8px' }}>📧</div>
          <div style={{ fontSize: '13px', color: mutedColor, marginBottom: '4px' }}>
            {listAccountsError && String(listAccountsError).trim()
              ? 'No accounts loaded (see message above).'
              : 'No email accounts connected'}
          </div>
          <div style={{ fontSize: '11px', color: isLightTheme ? '#94a3b8' : 'rgba(255,255,255,0.5)' }}>
            Connect your email account to use WRGuard email features
          </div>
        </div>
      ) : (
        /* Account List */
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {emailAccounts.map((account) => {
            const badge = accountConnectionBadge(account)
            return (
            <div
              key={account.id}
              style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '10px 12px',
                  background: isLightTheme ? 'white' : 'rgba(255,255,255,0.08)',
                  borderRadius: '8px',
                  border:
                    account.status === 'active' && account.processingPaused
                      ? isLightTheme
                        ? '1px solid rgba(217,119,6,0.45)'
                        : '1px solid rgba(251,191,36,0.55)'
                      : account.status === 'active'
                        ? isLightTheme
                          ? '1px solid rgba(34,197,94,0.3)'
                          : '1px solid rgba(34,197,94,0.4)'
                      : account.status === 'error'
                        ? isLightTheme
                          ? '1px solid rgba(234,179,8,0.45)'
                          : '1px solid rgba(234,179,8,0.5)'
                        : account.status === 'auth_error'
                          ? isLightTheme
                            ? '1px solid rgba(220,38,38,0.55)'
                            : '1px solid rgba(248,113,113,0.6)'
                          : isLightTheme
                            ? '1px solid rgba(239,68,68,0.3)'
                            : '1px solid rgba(239,68,68,0.4)',
                  ...(account.processingPaused
                    ? {
                        boxShadow: isLightTheme
                          ? 'inset 3px 0 0 rgba(217,119,6,0.85)'
                          : 'inset 3px 0 0 rgba(251,191,36,0.75)',
                      }
                    : {}),
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '18px' }}>
                    {account.provider === 'gmail'
                      ? '📧'
                      : account.provider === 'microsoft365'
                        ? '📨'
                        : account.provider === 'zoho'
                          ? '📬'
                          : '✉️'}
                  </span>
                  <div>
                    <div
                      style={{
                        fontSize: '13px',
                        fontWeight: '500',
                        color: textColor,
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <span>{account.email || account.displayName}</span>
                      <span style={{ color: mutedColor, fontWeight: 400 }}>·</span>
                      <span style={{ color: mutedColor, fontWeight: 500 }}>{providerDisplayLabel(account.provider)}</span>
                      <span style={{ color: mutedColor, fontWeight: 400 }}>·</span>
                      <RemoteSyncBadge
                        provider={account.provider}
                        processingPaused={account.processingPaused}
                        ingestionStatus={ingestionStatus}
                        isSandbox={isSandbox}
                      />
                      {account.processingPaused ? (
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            color: isLightTheme ? '#b45309' : '#fcd34d',
                            letterSpacing: 0.2,
                          }}
                          title="Mail sync is paused. Your sign-in is still saved."
                        >
                          ⏸ Paused
                        </span>
                      ) : null}
                    </div>
                    <div
                      style={{
                        fontSize: '10px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        marginTop: '2px',
                      }}
                    >
                      <span
                        style={{
                          width: '6px',
                          height: '6px',
                          borderRadius: '50%',
                          background: badge.dot,
                        }}
                      />
                      <span style={{ color: mutedColor }}>{badge.label}</span>
                    </div>
                    {account.processingPaused ? (
                      <div style={pausedRowNoteStyle(isLightTheme)}>
                        Syncing is off — this account stays connected. Your password and settings are unchanged.
                      </div>
                    ) : null}
                    {typeof onSetDeleteFromProviderOnLocalDelete === 'function' && !isSandbox ? (
                      <label
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 8,
                          marginTop: 10,
                          fontSize: 11,
                          lineHeight: 1.4,
                          color: 'var(--text-primary, var(--text-primary-prof, #0f172a))',
                          cursor: account.originDeleteFromProviderCapable === false ? 'not-allowed' : 'pointer',
                        }}
                        title={
                          account.originDeleteFromProviderCapable === false
                            ? account.originDeleteBlockReason ??
                              'Smart Sync is not available on this device (insufficient OAuth scope).'
                            : 'When enabled on this host device, local delete, archive, and sorting are mirrored to your provider mailbox. Deletes use Trash / Deleted Items (recoverable).'
                        }
                      >
                        <input
                          type="checkbox"
                          checked={account.deleteFromProviderOnLocalDelete === true}
                          disabled={account.originDeleteFromProviderCapable === false}
                          onChange={(e) =>
                            void onSetDeleteFromProviderOnLocalDelete(account.id, e.target.checked)
                          }
                          style={{ marginTop: 2, flexShrink: 0 }}
                        />
                        <span>
                          <span style={{ fontWeight: 600 }}>Smart Sync</span>
                          <span
                            style={{
                              display: 'block',
                              marginTop: 2,
                              fontSize: 10,
                              color: 'var(--text-secondary, var(--text-secondary-prof, #64748b))',
                            }}
                          >
                            Host only. Off by default. Mirrors local delete, archive, and sorting to your
                            provider so both stay consistent. Deletes use Trash / Deleted Items — not permanent.
                          </span>
                          {account.originDeleteFromProviderCapable === false &&
                          account.originDeleteBlockReason ? (
                            <span
                              style={{
                                display: 'block',
                                marginTop: 4,
                                fontSize: 10,
                                color: 'var(--text-primary, var(--text-primary-prof, #b45309))',
                                fontWeight: 500,
                              }}
                            >
                              Smart Sync unavailable on this device: {account.originDeleteBlockReason}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    ) : null}
                    <div
                      style={{
                        fontSize: '9px',
                        color: isLightTheme ? '#94a3b8' : 'rgba(255,255,255,0.45)',
                        marginTop: '4px',
                        fontFamily: 'ui-monospace, monospace',
                        wordBreak: 'break-all',
                      }}
                      title="Account id (debug / inbox DB account_id must match after reconnect)"
                    >
                      id {account.id} · {account.provider}
                    </div>
                    {account.status === 'auth_error' && account.provider === 'imap' && onUpdateImapCredentials ? (
                      <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                        <span
                          style={{
                            fontSize: 10,
                            fontWeight: 700,
                            color: '#b91c1c',
                            textTransform: 'uppercase',
                            letterSpacing: 0.4,
                          }}
                        >
                          Credentials required
                        </span>
                        <button
                          type="button"
                          onClick={() => onUpdateImapCredentials(account.id)}
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            padding: '6px 12px',
                            borderRadius: 6,
                            border: 'none',
                            cursor: 'pointer',
                            background: 'linear-gradient(135deg, #dc2626 0%, #b91c1c 100%)',
                            color: 'white',
                          }}
                        >
                          Update credentials
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  {typeof onSetProcessingPaused === 'function' ? (
                    <button
                      type="button"
                      onClick={() => void onSetProcessingPaused(account.id, !account.processingPaused)}
                      title={
                        account.processingPaused
                          ? 'Resume — turn mail sync back on (sign-in stays saved)'
                          : 'Pause — stop syncing mail; keeps account and credentials'
                      }
                      style={{
                        background: isLightTheme ? 'rgba(15,23,42,0.06)' : 'rgba(255,255,255,0.08)',
                        border: isLightTheme ? '1px solid rgba(15,23,42,0.12)' : '1px solid rgba(255,255,255,0.15)',
                        color: textColor,
                        cursor: 'pointer',
                        padding: '6px 10px',
                        fontSize: 11,
                        fontWeight: 600,
                        borderRadius: 6,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {account.processingPaused ? 'Resume' : 'Pause'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => onDisconnectEmail(account.id)}
                    title="Disconnect — remove this account from the app"
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: isLightTheme ? '#94a3b8' : 'rgba(255,255,255,0.5)',
                      cursor: 'pointer',
                      padding: '4px',
                      fontSize: '14px',
                    }}
                  >
                    ✕
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
      
      {/* Select account for sending */}
      {emailAccounts.length > 0 && (
        <div style={{ marginTop: '12px' }}>
          <label style={{ 
            fontSize: '11px', 
            fontWeight: 600, 
            marginBottom: '6px', 
            display: 'block', 
            color: mutedColor, 
            textTransform: 'uppercase', 
            letterSpacing: '0.5px' 
          }}>
            Default Account:
          </label>
          <select 
            value={selectedEmailAccountId || defaultEmailAccountRowId || ''} 
            onChange={(e) => onSelectEmailAccount(e.target.value)} 
            style={{ 
              width: '100%', 
              background: isLightTheme ? 'white' : 'rgba(255,255,255,0.1)', 
              border: isLightTheme ? '1px solid rgba(15,23,42,0.2)' : '1px solid rgba(255,255,255,0.2)', 
              color: textColor, 
              borderRadius: '6px', 
              padding: '8px 12px', 
              fontSize: '13px', 
              cursor: 'pointer', 
              outline: 'none' 
            }}
          >
            {emailAccounts.map(account => (
              <option key={account.id} value={account.id}>
                {account.email || account.displayName} ({account.provider})
                {account.processingPaused ? ' — Paused' : ''}
              </option>
            ))}
          </select>
        </div>
      )}
      {/* UX-2b: topology-aware orientation explainer */}
      <IngestionTopologyExplainer
        status={ingestionStatus ?? null}
        hasAccounts={emailAccounts.length > 0}
        onConnectEmail={onConnectEmail}
        theme={theme}
      />
    </div>
  )
}

export default EmailProvidersSection

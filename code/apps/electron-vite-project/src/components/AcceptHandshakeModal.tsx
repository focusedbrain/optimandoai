/**
 * AcceptHandshakeModal — Context Graph for handshake acceptance
 *
 * Mirrors the sender-side Context Graph: Vault Profiles + Ad-hoc tabs.
 * Receiver can attach context before accepting. Only hashes/commitments
 * travel in the handshake capsule; raw data syncs via first BEAP-Capsule.
 *
 * Vault gate: Accept is blocked until vault is unlocked. Policy checkboxes
 * are always interactive (no vault needed).
 */

import { useState, useEffect, useRef, Fragment } from 'react'
import { HandshakeContextProfilePicker } from '@ext/handshake/components/HandshakeContextProfilePicker'
import { acceptHandshake, getPrivacyOfferingSettings, savePrivacyOfferingSettings } from '@ext/handshake/handshakeRpc'
import {
  AcceptOverviewLines,
  AcceptorSideOverview,
  OfferPrivacySection,
  SignedRowsNote,
  acceptOfferKind,
  focusControl,
  type AcceptorEditTarget,
} from '@ext/handshake/components/AcceptPrivacyParts'
import {
  OpenPrivacySettingsButton,
  PrivacyAttachSwitch,
  PrivacyOfferingEditor,
  usePrivacySettings,
  type PrivacySettingsRpc,
} from '@ext/handshake/components/PrivacyOfferingEditor'
import { sendContextSummary, sendPolicyLabel } from '@ext/handshake/components/SendOverview'

/** Item I in the desktop: the editor reads and saves through the IPC shim. */
const DESKTOP_PRIVACY_RPC: PrivacySettingsRpc = {
  load: () => getPrivacyOfferingSettings(),
  save: (config) => savePrivacyOfferingSettings(config),
}
import { computeBlockHashClient } from '../utils/contextBlockHash'
import VaultStatusIndicator from './VaultStatusIndicator'
import PolicyRadioGroup, { DEFAULT_AI_POLICY, type PolicySelection } from './PolicyRadioGroup'
import type { ProfileContextItem, ContextBlockWithPolicy } from '../../../../packages/shared/src/handshake/types'
import { validateReceiverEmail, isSameAccountHandshakeEmails } from '@shared/handshake/receiverEmailValidation'
import {
  connectOfferConsentErrorCopy,
  connectOfferPreviewRows,
  connectOfferPrivacyInfo,
  connectOfferIsInternal,
  readConnectOfferPreview,
  INTERNAL_CONNECTION_NOTE,
} from '@shared/handshake/connectOfferPreview'

interface HandshakeRecord {
  handshake_id: string
  state: string
  initiator: { email: string; wrdesk_user_id: string } | null
  acceptor: { email: string; wrdesk_user_id: string } | null
  local_role: 'initiator' | 'acceptor'
  receiver_email?: string | null
  same_principal?: boolean | null
  initiator_device_role?: 'host' | 'sandbox' | null
  /** 6-digit pairing code from the initiate capsule's `receiver_pairing_code`. Main
   *  compares it with this device's own code at accept time; the user types nothing. */
  internal_peer_pairing_code?: string | null
  /** Staged Connect offer only: the preview main hashed; its hash goes back with the accept. */
  connect_offer_preview?: unknown
}

interface Props {
  record: HandshakeRecord
  onClose: () => void
  onSuccess: () => void
  canUseHsContextProfiles?: boolean
}

function generateBlockId(): string {
  return `blk_${crypto.randomUUID().slice(0, 12)}`
}

export default function AcceptHandshakeModal({
  record,
  onClose,
  onSuccess,
  canUseHsContextProfiles = false,
}: Props) {
  const [showContextGraph, setShowContextGraph] = useState(false)
  const [contextGraphTab, setContextGraphTab] = useState<'vault' | 'adhoc'>('vault')
  const [contextGraphText, setContextGraphText] = useState('')
  const [contextGraphType, setContextGraphType] = useState<'text' | 'json'>('text')
  const [selectedProfileItems, setSelectedProfileItems] = useState<ProfileContextItem[]>([])
  const [adhocBlockPolicy, setAdhocBlockPolicy] = useState<{ policy_mode: 'inherit' | 'override'; policy?: { ai_processing_mode: 'none' | 'local_only' | 'internal_and_cloud' } }>({ policy_mode: 'inherit' })
  const [accepting, setAccepting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isVaultUnlocked, setIsVaultUnlocked] = useState(false)
  const [vaultName, setVaultName] = useState<string | null>(null)
  const [vaultWarning, setVaultWarning] = useState(false)
  const [policies, setPolicies] = useState<PolicySelection>(DEFAULT_AI_POLICY)
  const [currentUserEmail, setCurrentUserEmail] = useState<string | null>(null)
  const [acceptorDeviceName, setAcceptorDeviceName] = useState('')
  const [acceptorDeviceRole, setAcceptorDeviceRole] = useState<'host' | 'sandbox'>('sandbox')

  const isInternal =
    record.same_principal === true ||
    isSameAccountHandshakeEmails(record.initiator?.email, record.receiver_email)

  const counterpartyEmail = record.initiator?.email ?? '(unknown)'

  const offerPreview = readConnectOfferPreview(record.connect_offer_preview)
  const offerPreviewRows = offerPreview ? connectOfferPreviewRows(offerPreview) : []
  const offerPrivacy = offerPreview ? connectOfferPrivacyInfo(offerPreview) : null
  const offerKind = acceptOfferKind(offerPreview, isInternal)
  /** H2: the acceptor's own "Attach privacy information" (mutual agreements only; off by default). */
  const [attachPrivacy, setAttachPrivacy] = useState(false)
  const [showPrivacyEditor, setShowPrivacyEditor] = useState(false)
  const [errorOpensPrivacyEditor, setErrorOpensPrivacyEditor] = useState(false)
  const privacySettings = usePrivacySettings(DESKTOP_PRIVACY_RPC)
  const policyRef = useRef<HTMLDivElement | null>(null)
  const contextRef = useRef<HTMLDivElement | null>(null)
  const deviceNameRef = useRef<HTMLInputElement | null>(null)
  const deviceRoleRef = useRef<HTMLDivElement | null>(null)
  const attachRef = useRef<HTMLDivElement | null>(null)

  // LAYER 4 — Receiver email guard (defense in depth)
  const receiverCheck = validateReceiverEmail(record.receiver_email, currentUserEmail)
  const receiverEmailMismatch = currentUserEmail != null && !receiverCheck.valid

  useEffect(() => {
    const checkVault = async () => {
      try {
        const status = await window.handshakeView?.getVaultStatus?.()
        setIsVaultUnlocked(status?.isUnlocked ?? false)
        setVaultName(status?.name ?? null)
        setCurrentUserEmail(status?.email ?? null)
      } catch {
        setIsVaultUnlocked(false)
        setVaultName(null)
        setCurrentUserEmail(null)
      }
    }
    checkVault()
    const handler = () => checkVault()
    window.addEventListener('vault-status-changed', handler)
    return () => window.removeEventListener('vault-status-changed', handler)
  }, [])

  useEffect(() => {
    const opp =
      record.initiator_device_role === 'host'
        ? 'sandbox'
        : record.initiator_device_role === 'sandbox'
          ? 'host'
          : 'sandbox'
    setAcceptorDeviceRole(opp)
  }, [record.handshake_id, record.initiator_device_role])

  useEffect(() => {
    const om = (window as unknown as {
      orchestratorMode?: {
        getDeviceInfo?: () => Promise<{ deviceName?: string } | null>
      }
    }).orchestratorMode
    om?.getDeviceInfo?.().then((info) => {
      if (info?.deviceName) setAcceptorDeviceName(info.deviceName)
    }).catch(() => { /* the name field stays editable; main validates it on accept */ })
  }, [])

  // Rehydration: restore draft from localStorage when modal opens
  useEffect(() => {
    try {
      const key = `handshake-accept-draft-${record.handshake_id}`
      const raw = localStorage.getItem(key)
      if (raw) {
        const draft = JSON.parse(raw) as {
          selectedProfileItems?: ProfileContextItem[]
          contextGraphText?: string
          contextGraphType?: 'text' | 'json'
          adhocBlockPolicy?: { policy_mode: 'inherit' | 'override'; policy?: { ai_processing_mode: 'none' | 'local_only' | 'internal_and_cloud' } }
        }
        if (draft.selectedProfileItems?.length) setSelectedProfileItems(draft.selectedProfileItems)
        if (draft.contextGraphText != null) setContextGraphText(draft.contextGraphText)
        if (draft.contextGraphType) setContextGraphType(draft.contextGraphType)
        if (draft.adhocBlockPolicy) setAdhocBlockPolicy(draft.adhocBlockPolicy)
      }
    } catch {
      /* ignore */
    }
  }, [record.handshake_id])

  // Persist draft to localStorage when context changes
  useEffect(() => {
    try {
      const key = `handshake-accept-draft-${record.handshake_id}`
      const draft = {
        selectedProfileItems,
        contextGraphText,
        contextGraphType,
        adhocBlockPolicy,
      }
      localStorage.setItem(key, JSON.stringify(draft))
    } catch {
      /* ignore */
    }
  }, [record.handshake_id, selectedProfileItems, contextGraphText, contextGraphType, adhocBlockPolicy])

  const buildContextBlocks = async (): Promise<ContextBlockWithPolicy[]> => {
    const blocks: ContextBlockWithPolicy[] = []

    // Ad-hoc: normalize text/JSON to content, compute hash, include per-item policy
    const text = contextGraphText.trim()
    if (text) {
      let content: string | Record<string, unknown>
      if (contextGraphType === 'json') {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>
          content = parsed
        } catch {
          content = text
        }
      } else {
        content = text
      }
      const blockHash = await computeBlockHashClient(content)
      blocks.push({
        block_id: generateBlockId(),
        block_hash: blockHash,
        type: 'plaintext',
        content,
        scope_id: 'acceptor',
        policy_mode: adhocBlockPolicy.policy_mode,
        policy: adhocBlockPolicy.policy,
      })
    }

    return blocks
  }

  const handleAccept = async () => {
    setError(null)
    setErrorOpensPrivacyEditor(false)
    if (!isVaultUnlocked) {
      setVaultWarning(true)
      return
    }
    setAccepting(true)
    try {
      const context_blocks = await buildContextBlocks()
      // Payload to `acceptHandshake` (shim). No key material: main generates the per-handshake
      // key sets. Internal accepts add `device_name` / `device_role`; main checks the
      // capsule's pairing code against this device's own code. Do not set
      // `device_role` here for cross-principal.
      const contextOpts: {
        context_blocks?: ContextBlockWithPolicy[]
        profile_ids?: string[]
        profile_items?: ProfileContextItem[]
        policy_selections?: { ai_processing_mode: 'none' | 'local_only' | 'internal_and_cloud' }
        device_name?: string
        device_role?: 'host' | 'sandbox'
        expected_preview_hash?: string
        attach_privacy?: boolean
      } = {
        policy_selections: policies,
      }
      if (offerPreview) contextOpts.expected_preview_hash = offerPreview.preview_hash
      if (offerKind === 'mutual' && attachPrivacy) contextOpts.attach_privacy = true
      if (context_blocks.length > 0) contextOpts.context_blocks = context_blocks
      if (selectedProfileItems.length > 0) {
        contextOpts.profile_ids = selectedProfileItems.map((i) => i.profile_id)
        contextOpts.profile_items = selectedProfileItems
      }
      if (isInternal) {
        if (acceptorDeviceName.trim()) contextOpts.device_name = acceptorDeviceName.trim()
        contextOpts.device_role = acceptorDeviceRole
      }

      const result = await acceptHandshake(
        record.handshake_id,
        'reciprocal',
        '',
        contextOpts,
      )

      if (!result) {
        // No answer from the main process is not an acceptance.
        setError('The desktop app did not answer the accept request. Check that it is running and signed in, then try again.')
      } else if (result.success !== false) {
        try {
          localStorage.removeItem(`handshake-accept-draft-${record.handshake_id}`)
        } catch {
          /* ignore */
        }
        onSuccess()
        onClose()
      } else {
        const reason = (result as any)?.reason
        setErrorOpensPrivacyEditor((result as any)?.open_privacy_editor === true)
        const msg = (result as any)?.error ?? (result as any)?.local_result?.error ?? 'Accept failed.'
        setError(
          reason === 'VAULT_LOCKED'
            ? 'Please unlock your vault to accept. Use the Vault section to unlock, then try again.'
            : connectOfferConsentErrorCopy(reason) ?? msg,
        )
      }
    } catch (err: any) {
      setError(err?.message ?? 'Accept failed.')
    } finally {
      setAccepting(false)
    }
  }

  const borderColor = 'rgba(147,51,234,0.14)'
  const mutedColor = '#6b7280'

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.4)',
        backdropFilter: 'blur(3px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
        padding: '16px',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%',
          maxWidth: '480px',
          background: '#ffffff',
          borderRadius: '12px',
          boxShadow: '0 20px 60px rgba(0,0,0,0.18)',
          overflow: 'hidden',
          maxHeight: 'calc(100vh - 60px)',
          overflowY: 'auto',
        }}
      >
        <div style={{ padding: '16px 20px', borderBottom: `1px solid ${borderColor}` }}>
          <div style={{ fontSize: '16px', fontWeight: 700, color: '#0f172a', marginBottom: '4px' }}>
            Handshake Response
          </div>
          <div style={{ fontSize: '12px', color: mutedColor }}>
            From {counterpartyEmail}
          </div>
        </div>

        {offerPreviewRows.length > 0 && (
          <section
            aria-label="What you are agreeing to"
            data-testid="connect-offer-preview"
            style={{
              margin: '12px 16px',
              padding: '10px 14px',
              background: '#f8fafc',
              color: '#0f172a',
              border: `1px solid ${borderColor}`,
              borderRadius: '10px',
            }}
          >
            <div style={{ fontSize: '12px', fontWeight: 700, marginBottom: '6px' }}>What you are agreeing to</div>
            <SignedRowsNote color="#475569" />
            <dl
              style={{
                margin: 0,
                display: 'grid',
                gridTemplateColumns: 'max-content 1fr',
                columnGap: '12px',
                rowGap: '4px',
                fontSize: '12px',
                lineHeight: 1.45,
              }}
            >
              {offerPreviewRows.map((row) => (
                <Fragment key={row.label}>
                  <dt style={{ color: '#475569', fontWeight: 600 }}>{row.label}</dt>
                  <dd style={{ margin: 0, color: '#0f172a', overflowWrap: 'anywhere' }}>{row.value}</dd>
                </Fragment>
              ))}
            </dl>
          </section>
        )}

        {(isInternal || connectOfferIsInternal(offerPreview)) && (
          <div
            data-testid="internal-connection-note"
            style={{
              margin: '12px 16px',
              padding: '10px 14px',
              background: '#f8fafc',
              color: '#0f172a',
              border: `1px solid ${borderColor}`,
              borderRadius: '10px',
              fontSize: '12px',
              lineHeight: 1.45,
            }}
          >
            {INTERNAL_CONNECTION_NOTE}
          </div>
        )}

        <AcceptOverviewLines info={offerPrivacy} colors={{ text: '#0f172a', muted: '#475569', border: borderColor, background: '#f8fafc', warn: '#b45309' }} style={{ margin: '12px 16px', padding: '10px 14px', background: '#f8fafc', color: '#0f172a', border: `1px solid ${borderColor}`, borderRadius: '10px' }} />

        {offerPrivacy && <OfferPrivacySection info={offerPrivacy} colors={{ text: '#0f172a', muted: '#475569', border: borderColor, background: '#f8fafc', warn: '#b45309' }} style={{ margin: '12px 16px', padding: '10px 14px', background: '#f8fafc', color: '#0f172a', border: `1px solid ${borderColor}`, borderRadius: '10px' }} />}

        <AcceptorSideOverview
          input={{
            kind: offerKind,
            deviceName: acceptorDeviceName,
            deviceRole: acceptorDeviceRole,
            policyLabel: sendPolicyLabel(policies),
            contextSummary: sendContextSummary({
              profiles: selectedProfileItems.length,
              adhoc: contextGraphText.trim().length > 0,
              message: false,
            }),
            attachPrivacy,
          }}
          onEdit={(target: AcceptorEditTarget) => {
            if (target === 'device_name') focusControl(deviceNameRef.current)
            else if (target === 'device_role') focusControl(deviceRoleRef.current)
            else if (target === 'policy') focusControl(policyRef.current)
            else if (target === 'context') {
              setShowContextGraph(true)
              focusControl(contextRef.current)
            } else if (target === 'attach_privacy') focusControl(attachRef.current)
          }}
          colors={{ text: '#0f172a', muted: '#475569', border: borderColor, background: '#f8fafc', warn: '#b45309' }}
          style={{ margin: '12px 16px', padding: '10px 14px', background: '#f8fafc', color: '#0f172a', border: `1px solid ${borderColor}`, borderRadius: '10px' }}
        />

        {offerKind === 'mutual' && (
          <div ref={attachRef} tabIndex={-1} data-testid="accept-attach-privacy-section" style={{ margin: '12px 16px', padding: '10px 14px', background: '#f8fafc', color: '#0f172a', border: `1px solid ${borderColor}`, borderRadius: '10px' }}>
            <PrivacyAttachSwitch
              checked={attachPrivacy}
              onChange={setAttachPrivacy}
              settings={privacySettings.settings}
              loading={privacySettings.loading}
              loadError={privacySettings.error}
              onOpenEditor={() => setShowPrivacyEditor(true)}
            />
          </div>
        )}
        {showPrivacyEditor && (
          <PrivacyOfferingEditor
            rpc={DESKTOP_PRIVACY_RPC}
            onClose={() => setShowPrivacyEditor(false)}
            onSaved={(p) => privacySettings.setSettings(p)}
          />
        )}

        {receiverEmailMismatch && (
          <div
            style={{
              margin: '12px 16px',
              padding: '12px 14px',
              background: 'rgba(220,38,38,0.12)',
              border: '1px solid rgba(220,38,38,0.4)',
              borderRadius: '8px',
              fontSize: '12px',
              color: '#b91c1c',
              lineHeight: 1.5,
            }}
          >
            Security check failed: This handshake is addressed to {record.receiver_email ?? '(unknown)'}. Your account ({currentUserEmail}) cannot accept it. Contact the sender to issue a new handshake for your email.
          </div>
        )}

        <div style={{ margin: '0 16px 12px' }}>
          <VaultStatusIndicator
            vaultName={vaultName}
            isUnlocked={isVaultUnlocked}
            warningEscalated={vaultWarning}
          />
        </div>

        <div ref={policyRef} tabIndex={-1} style={{ margin: '0 16px 12px' }}>
          <PolicyRadioGroup value={policies} onChange={setPolicies} readOnly={false} variant="light" />
        </div>

        {/* Context Graph — same pattern as SendHandshakeDelivery */}
        <div
          ref={contextRef}
          tabIndex={-1}
          style={{
            margin: '12px 16px',
            border: `1px solid ${showContextGraph ? 'rgba(139,92,246,0.28)' : borderColor}`,
            borderRadius: '10px',
            overflow: 'hidden',
            transition: 'border-color 0.15s',
          }}
        >
          <button
            type="button"
            onClick={() => setShowContextGraph((v) => !v)}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 14px',
              background: showContextGraph ? 'rgba(139,92,246,0.08)' : 'rgba(0,0,0,0.02)',
              border: 'none',
              color: showContextGraph ? '#7c3aed' : mutedColor,
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer',
              textAlign: 'left',
            }}
          >
            <span>🧠 Add a Context Graph</span>
            <span style={{ fontSize: '10px', opacity: 0.7 }}>
              {showContextGraph ? '▲ Collapse' : '▼ Expand'}
            </span>
          </button>

          {showContextGraph && (
            <div style={{ borderTop: `1px solid ${borderColor}` }}>
              <div style={{ display: 'flex', borderBottom: `1px solid ${borderColor}` }}>
                {(['vault', 'adhoc'] as const).map((tab) => {
                  const active = contextGraphTab === tab
                  return (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setContextGraphTab(tab)}
                      style={{
                        flex: 1,
                        padding: '8px 10px',
                        fontSize: '11px',
                        fontWeight: active ? 700 : 500,
                        background: active ? 'rgba(139,92,246,0.08)' : 'transparent',
                        border: 'none',
                        borderBottom: active ? '2px solid #8b5cf6' : '2px solid transparent',
                        color: active ? '#7c3aed' : mutedColor,
                        cursor: 'pointer',
                      }}
                    >
                      {tab === 'vault' ? '🗂 Vault Profiles' : '✏️ Ad-hoc Context'}
                    </button>
                  )
                })}
              </div>

              {contextGraphTab === 'vault' && (
                <div style={{ padding: '12px 14px' }}>
                  <div
                    style={{
                      padding: '9px 12px',
                      background: 'rgba(139,92,246,0.08)',
                      borderRadius: '8px',
                      fontSize: '11px',
                      color: mutedColor,
                      lineHeight: 1.5,
                      marginBottom: '10px',
                    }}
                  >
                    Attach your own context profiles to share with the initiator. The initiator's context (if any) will sync automatically once you accept.
                  </div>
                  {canUseHsContextProfiles ? (
                    <HandshakeContextProfilePicker
                      selectedItems={selectedProfileItems}
                      onChange={setSelectedProfileItems}
                      defaultPolicy={policies}
                      theme="standard"
                      disabled={accepting}
                      isVaultUnlocked={isVaultUnlocked}
                    />
                  ) : (
                    <div
                      style={{
                        padding: '16px',
                        textAlign: 'center',
                        border: `1px dashed ${borderColor}`,
                        borderRadius: '8px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px',
                      }}
                    >
                      <div style={{ fontSize: '20px' }}>🔒</div>
                      <div style={{ fontSize: '12px', fontWeight: 600, color: '#0f172a' }}>
                        Publisher / Enterprise feature
                      </div>
                      <div style={{ fontSize: '11px', color: mutedColor, lineHeight: 1.5 }}>
                        Upgrade to attach Vault Profiles when accepting handshakes.
                      </div>
                    </div>
                  )}
                </div>
              )}

              {contextGraphTab === 'adhoc' && (
                <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div
                    style={{
                      padding: '9px 12px',
                      background: 'rgba(59,130,246,0.06)',
                      border: '1px solid rgba(59,130,246,0.2)',
                      borderRadius: '8px',
                      fontSize: '11px',
                      color: mutedColor,
                      lineHeight: 1.5,
                    }}
                  >
                    ℹ️ Ad-hoc context is normalized to plain text. JSON is rendered as Key: Value lines.
                  </div>
                  <div>
                    <label
                      style={{
                        fontSize: '11px',
                        fontWeight: 600,
                        marginBottom: '5px',
                        display: 'block',
                        color: mutedColor,
                        textTransform: 'uppercase',
                        letterSpacing: '0.5px',
                      }}
                    >
                      Format
                    </label>
                    <select
                      value={contextGraphType}
                      onChange={(e) => setContextGraphType(e.target.value as 'text' | 'json')}
                      disabled={accepting}
                      style={{
                        width: '100%',
                        padding: '9px 12px',
                        background: 'white',
                        border: `1px solid ${borderColor}`,
                        borderRadius: '8px',
                        fontSize: '13px',
                      }}
                    >
                      <option value="text">📝 Plain Text</option>
                      <option value="json">📦 JSON / Structured Data</option>
                    </select>
                  </div>
                  <div>
                    <label
                      style={{
                        fontSize: '11px',
                        fontWeight: 600,
                        marginBottom: '5px',
                        display: 'block',
                        color: mutedColor,
                        textTransform: 'uppercase',
                        letterSpacing: '0.5px',
                      }}
                    >
                      {contextGraphType === 'json' ? 'JSON Payload' : 'Context Content'}
                    </label>
                    <textarea
                      value={contextGraphText}
                      onChange={(e) => setContextGraphText(e.target.value)}
                      disabled={accepting}
                      placeholder={
                        contextGraphType === 'json'
                          ? '{"key": "value", ...}'
                          : 'Enter context to share with the initiator...'
                      }
                      rows={4}
                      style={{
                        width: '100%',
                        padding: '9px 12px',
                        background: 'white',
                        border: `1px solid ${borderColor}`,
                        borderRadius: '8px',
                        fontSize: '13px',
                        resize: 'vertical',
                        lineHeight: 1.5,
                        fontFamily: contextGraphType === 'json' ? 'monospace' : 'inherit',
                        boxSizing: 'border-box',
                      }}
                    />
                  </div>
                  {contextGraphText.trim() && (
                    <div style={{ padding: '8px 12px', background: 'rgba(139,92,246,0.06)', borderRadius: '8px', border: `1px solid ${borderColor}` }}>
                      <div style={{ fontSize: '10px', fontWeight: 600, color: mutedColor, marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>
                        Policy for this ad-hoc context
                      </div>
                      <div style={{ display: 'flex', gap: '8px', marginBottom: '6px' }}>
                        <button
                          type="button"
                          onClick={() => setAdhocBlockPolicy({ policy_mode: 'inherit' })}
                          disabled={accepting}
                          style={{
                            padding: '4px 10px',
                            fontSize: '11px',
                            background: adhocBlockPolicy.policy_mode === 'inherit' ? 'rgba(139,92,246,0.2)' : 'transparent',
                            border: `1px solid ${adhocBlockPolicy.policy_mode === 'inherit' ? '#8b5cf6' : borderColor}`,
                            borderRadius: '6px',
                            color: adhocBlockPolicy.policy_mode === 'inherit' ? '#5b21b6' : mutedColor,
                            cursor: accepting ? 'not-allowed' : 'pointer',
                          }}
                        >
                          Use default
                        </button>
                        <button
                          type="button"
                            onClick={() => setAdhocBlockPolicy({ policy_mode: 'override', policy: { ai_processing_mode: policies.ai_processing_mode } })}
                          disabled={accepting}
                          style={{
                            padding: '4px 10px',
                            fontSize: '11px',
                            background: adhocBlockPolicy.policy_mode === 'override' ? 'rgba(139,92,246,0.2)' : 'transparent',
                            border: `1px solid ${adhocBlockPolicy.policy_mode === 'override' ? '#8b5cf6' : borderColor}`,
                            borderRadius: '6px',
                            color: adhocBlockPolicy.policy_mode === 'override' ? '#5b21b6' : mutedColor,
                            cursor: accepting ? 'not-allowed' : 'pointer',
                          }}
                        >
                          Override
                        </button>
                      </div>
                      {adhocBlockPolicy.policy_mode === 'override' && adhocBlockPolicy.policy && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          {(['none', 'local_only', 'internal_and_cloud'] as const).map((m) => (
                            <label key={m} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', cursor: accepting ? 'default' : 'pointer', color: '#374151' }}>
                              <input
                                type="radio"
                                name="adhoc-ai-policy-accept"
                                checked={(adhocBlockPolicy.policy.ai_processing_mode ?? 'local_only') === m}
                                disabled={accepting}
                                onChange={() => setAdhocBlockPolicy({ ...adhocBlockPolicy, policy: { ai_processing_mode: m } })}
                                style={{ accentColor: '#8b5cf6' }}
                              />
                              <span>{m === 'none' ? 'No AI processing' : m === 'local_only' ? 'Internal AI only' : 'Allow Internal + Cloud AI'}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {error && (
          <div
            style={{
              margin: '0 16px 12px',
              padding: '10px 13px',
              background: 'rgba(239,68,68,0.10)',
              border: '1px solid rgba(239,68,68,0.30)',
              borderRadius: '8px',
              fontSize: '11px',
              color: '#ef4444',
            }}
          >
            <span data-testid="accept-error-text">{error}</span>
            {errorOpensPrivacyEditor && (
              <OpenPrivacySettingsButton onClick={() => setShowPrivacyEditor(true)} testId="accept-error-open-privacy-editor" />
            )}
          </div>
        )}

        {isInternal && (
          <div
            style={{
              margin: '0 16px 12px',
              padding: '12px',
              background: 'rgba(83,74,183,0.06)',
              borderRadius: '8px',
            }}
          >
            <div style={{ fontWeight: 500, marginBottom: '8px', fontSize: '13px', color: '#0f172a' }}>
              Internal handshake — configure this device
            </div>
            <div style={{ marginBottom: '8px' }}>
              <label style={{ fontSize: '12px', color: mutedColor, display: 'block', marginBottom: '4px' }}>
                Device name
              </label>
              <input
                ref={deviceNameRef}
                type="text"
                value={acceptorDeviceName}
                onChange={(e) => setAcceptorDeviceName(e.target.value)}
                placeholder="e.g. Office Mini PC"
                style={{
                  width: '100%',
                  padding: '6px 8px',
                  borderRadius: '6px',
                  border: `1px solid ${borderColor}`,
                  fontSize: '13px',
                  boxSizing: 'border-box',
                }}
              />
            </div>
            <div>
              <label style={{ fontSize: '12px', color: mutedColor, display: 'block', marginBottom: '4px' }}>
                This device is:
              </label>
              <div ref={deviceRoleRef} tabIndex={-1} style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => setAcceptorDeviceRole('host')}
                  style={{
                    flex: 1,
                    padding: '6px',
                    borderRadius: '6px',
                    fontSize: '12px',
                    cursor: 'pointer',
                    background: acceptorDeviceRole === 'host' ? '#534AB7' : 'transparent',
                    color: acceptorDeviceRole === 'host' ? '#fff' : mutedColor,
                    border: acceptorDeviceRole === 'host' ? 'none' : `1px solid ${borderColor}`,
                  }}
                >Host</button>
                <button
                  type="button"
                  onClick={() => setAcceptorDeviceRole('sandbox')}
                  style={{
                    flex: 1,
                    padding: '6px',
                    borderRadius: '6px',
                    fontSize: '12px',
                    cursor: 'pointer',
                    background: acceptorDeviceRole === 'sandbox' ? '#534AB7' : 'transparent',
                    color: acceptorDeviceRole === 'sandbox' ? '#fff' : mutedColor,
                    border: acceptorDeviceRole === 'sandbox' ? 'none' : `1px solid ${borderColor}`,
                  }}
                >Sandbox</button>
              </div>
            </div>
          </div>
        )}

        <div
          style={{
            padding: '16px 20px',
            borderTop: `1px solid ${borderColor}`,
            display: 'flex',
            gap: '10px',
            justifyContent: 'flex-end',
          }}
        >
          <button
            onClick={onClose}
            style={{
              padding: '9px 18px',
              background: 'rgba(0,0,0,0.04)',
              border: `1px solid ${borderColor}`,
              borderRadius: '8px',
              color: '#374151',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          {!receiverEmailMismatch && (() => {
            const disabled = accepting || !isVaultUnlocked
            const title = !isVaultUnlocked ? 'Unlock your Vault to accept' : undefined
            const label = accepting
              ? 'Accepting…'
              : !isVaultUnlocked
                ? '🔒 Unlock Vault to Accept'
                : 'Accept'
            return (
              <button
                onClick={handleAccept}
                disabled={disabled}
                title={title}
                style={{
                  padding: '9px 18px',
                  background: disabled ? 'rgba(34,197,94,0.4)' : 'rgba(34,197,94,0.9)',
                  border: 'none',
                  borderRadius: '8px',
                  color: 'white',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: disabled ? 'not-allowed' : 'pointer',
                }}
              >
                {label}
              </button>
            )
          })()}
        </div>
      </div>
    </div>
  )
}

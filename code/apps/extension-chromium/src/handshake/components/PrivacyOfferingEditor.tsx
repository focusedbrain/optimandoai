/**
 * Item I — "Privacy information for your offerings": the editor, the per-side
 * "Attach privacy information" switch, and the hook both use.
 *
 * Values, lists and limits come from desktop main; main validates with privacyBlock.ts on save
 * and computes notice_hash / terms_hash (shown read-only, never typed). Draft values ("[DRAFT]"
 * text, version "draft-0") may be saved, but a block is never attached from them: the switch
 * stays off and says why, with a button that opens this editor.
 *
 * Used by Settings (extension), the send form and both accept dialogs. RPC functions are
 * injectable so each host passes its own bridge (the desktop passes its IPC shim).
 */
import React, { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ATTACH_PRIVACY_DRAFT_HINT,
  ATTACH_PRIVACY_LABEL,
  NOT_CONFIGURED,
  OPEN_PRIVACY_SETTINGS_LABEL,
  PRIVACY_FIELD_LABELS,
  PRIVACY_SETTINGS_TITLE,
  privacyListLabel,
  storageBasisLabel,
  type PrivacySettingsPayload,
  type PrivacySettingsResult,
  type PrivacySettingsValues,
} from '@shared/handshake/privacySettings'
import { getPrivacyOfferingSettings, savePrivacyOfferingSettings } from '../handshakeRpc'

export interface PrivacySettingsRpc {
  load: () => Promise<PrivacySettingsResult>
  save: (config: Partial<PrivacySettingsValues>) => Promise<PrivacySettingsResult>
}

export const defaultPrivacySettingsRpc: PrivacySettingsRpc = {
  load: getPrivacyOfferingSettings,
  save: savePrivacyOfferingSettings,
}

/** Load the settings; `reload` after the editor saved. */
export function usePrivacySettings(rpc: PrivacySettingsRpc = defaultPrivacySettingsRpc): {
  settings: PrivacySettingsPayload | null
  error: string | null
  loading: boolean
  reload: () => Promise<void>
  setSettings: (p: PrivacySettingsPayload) => void
} {
  const [settings, setSettings] = useState<PrivacySettingsPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const r = await rpc.load()
      if (r && r.success) {
        setSettings(r)
        setError(null)
      } else {
        setError((r as { error?: string })?.error ?? 'Could not read the privacy settings.')
      }
    } catch (e) {
      setError(`Could not read the privacy settings: ${(e as Error)?.message ?? String(e)}`)
    } finally {
      setLoading(false)
    }
  }, [rpc])
  useEffect(() => {
    void reload()
  }, [reload])
  return { settings, error, loading, reload, setSettings }
}

const box: React.CSSProperties = {
  border: '1px solid rgba(148,163,184,0.45)',
  borderRadius: '8px',
  padding: '10px 12px',
  fontSize: '12px',
  lineHeight: 1.45,
}

const buttonStyle: React.CSSProperties = {
  padding: '4px 10px',
  fontSize: '12px',
  borderRadius: '6px',
  border: '1px solid rgba(100,116,139,0.6)',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
}

/** The "Open privacy settings" button (sending guard, switch hint, editor entry). */
export function OpenPrivacySettingsButton({ onClick, testId = 'open-privacy-settings' }: { onClick: () => void; testId?: string }) {
  return (
    <button type="button" onClick={onClick} data-testid={testId} style={buttonStyle}>
      {OPEN_PRIVACY_SETTINGS_LABEL}
    </button>
  )
}

/**
 * The per-side switch (H1/H2). Off by default. Cannot be turned on while this side's settings
 * hold draft values; then it says so, with the button to the editor.
 */
export function PrivacyAttachSwitch({
  checked,
  onChange,
  settings,
  loading,
  loadError,
  onOpenEditor,
  testId = 'attach-privacy',
}: {
  checked: boolean
  onChange: (next: boolean) => void
  settings: PrivacySettingsPayload | null
  loading?: boolean
  loadError?: string | null
  onOpenEditor: () => void
  testId?: string
}) {
  const draft = (settings?.draft_fields.length ?? 0) > 0
  const invalid = settings !== null && !settings.valid
  const blocked = !settings || draft || invalid
  useEffect(() => {
    if (blocked && checked) onChange(false)
  }, [blocked, checked, onChange])
  return (
    <div data-testid={`${testId}-row`} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', cursor: blocked ? 'not-allowed' : 'pointer' }}>
        <input
          type="checkbox"
          data-testid={testId}
          checked={checked && !blocked}
          disabled={blocked}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{ATTACH_PRIVACY_LABEL}</span>
      </label>
      <div style={{ fontSize: '11px', opacity: 0.8 }}>
        Optional. Describes only your own processing of the other side's data. The other side cannot require it, and leaving
        it off never blocks the handshake.
      </div>
      {!loading && (draft || invalid || loadError) && (
        <div data-testid={`${testId}-blocked`} style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '11px' }}>
          <span>
            {loadError
              ? loadError
              : draft
                ? ATTACH_PRIVACY_DRAFT_HINT
                : `Your privacy information is not valid (${settings?.problem ?? 'unknown problem'}).`}
          </span>
          <OpenPrivacySettingsButton onClick={onOpenEditor} testId={`${testId}-open-editor`} />
        </div>
      )}
    </div>
  )
}

type FormState = PrivacySettingsValues

function inputStyle(invalid: boolean): React.CSSProperties {
  return {
    width: '100%',
    boxSizing: 'border-box',
    padding: '5px 8px',
    fontSize: '12px',
    borderRadius: '6px',
    border: `1px solid ${invalid ? '#dc2626' : 'rgba(148,163,184,0.6)'}`,
    background: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
  }
}

/** The editor, as a modal dialog. */
export function PrivacyOfferingEditor({
  onClose,
  onSaved,
  rpc = defaultPrivacySettingsRpc,
}: {
  onClose: () => void
  onSaved?: (payload: PrivacySettingsPayload) => void
  rpc?: PrivacySettingsRpc
}) {
  const { settings, error: loadError, loading, setSettings } = usePrivacySettings(rpc)
  const [form, setForm] = useState<FormState | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<{ message: string; field: string | null } | null>(null)
  const [savedNote, setSavedNote] = useState(false)

  useEffect(() => {
    if (settings && !form) setForm({ ...settings.config })
  }, [settings, form])

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => (f ? { ...f, [key]: value } : f))
    setSavedNote(false)
  }

  const save = async () => {
    if (!form) return
    setSaving(true)
    setSaveError(null)
    try {
      const payload: Partial<PrivacySettingsValues> = { ...form }
      if (form.storage_period_basis === 'connection_lifetime') delete payload.storage_period_days
      const r = await rpc.save(payload)
      if (r && r.success) {
        setSettings(r)
        setForm({ ...r.config })
        setSavedNote(true)
        onSaved?.(r)
      } else {
        const f = r as { error?: string; field?: string | null }
        setSaveError({ message: f.error ?? 'The privacy settings could not be saved.', field: f.field ?? null })
      }
    } catch (e) {
      setSaveError({ message: `The privacy settings could not be saved: ${(e as Error)?.message ?? String(e)}`, field: null })
    } finally {
      setSaving(false)
    }
  }

  const draft = new Set(settings?.draft_fields ?? [])
  const limit = (k: string) => settings?.limits?.[k]
  const fieldError = (k: string) => saveError?.field === k

  const textField = (key: keyof FormState, multiline = false) => (
    <label key={key} style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
      <span style={{ fontSize: '11px', fontWeight: 600 }}>
        {PRIVACY_FIELD_LABELS[key]}
        {draft.has(key) && (
          <span data-testid={`privacy-field-draft-${key}`} style={{ marginLeft: '6px', color: '#b45309', fontWeight: 500 }}>
            {NOT_CONFIGURED}
          </span>
        )}
      </span>
      {multiline ? (
        <textarea
          data-testid={`privacy-field-${key}`}
          rows={4}
          maxLength={limit(key)}
          value={String(form?.[key] ?? '')}
          onChange={(e) => set(key, e.target.value as never)}
          style={{ ...inputStyle(fieldError(key)), resize: 'vertical' }}
        />
      ) : (
        <input
          data-testid={`privacy-field-${key}`}
          type="text"
          maxLength={limit(key)}
          value={String(form?.[key] ?? '')}
          onChange={(e) => set(key, e.target.value as never)}
          style={inputStyle(fieldError(key))}
        />
      )}
    </label>
  )

  const selectField = (key: 'purpose' | 'legal_basis') => (
    <label key={key} style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
      <span style={{ fontSize: '11px', fontWeight: 600 }}>{PRIVACY_FIELD_LABELS[key]}</span>
      <select
        data-testid={`privacy-field-${key}`}
        value={form?.[key] ?? ''}
        onChange={(e) => set(key, e.target.value)}
        style={inputStyle(fieldError(key))}
      >
        {(settings?.lists[key] ?? []).map((v) => (
          <option key={v} value={v}>
            {privacyListLabel(v)}
          </option>
        ))}
      </select>
    </label>
  )

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={PRIVACY_SETTINGS_TITLE}
      data-testid="privacy-offering-editor"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 2147483650,
        background: 'rgba(15,23,42,0.55)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <div
        style={{
          background: '#ffffff',
          color: '#0f172a',
          width: 'min(640px, 94vw)',
          maxHeight: '90vh',
          overflowY: 'auto',
          borderRadius: '12px',
          padding: '16px 18px',
          boxShadow: '0 20px 50px rgba(0,0,0,0.35)',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: '15px' }}>{PRIVACY_SETTINGS_TITLE}</h3>
          <button type="button" onClick={onClose} data-testid="privacy-editor-close" style={buttonStyle} aria-label="Close">
            Close
          </button>
        </div>
        <div style={{ ...box, background: '#f8fafc' }}>
          Attached to a handshake only where you turn on "{ATTACH_PRIVACY_LABEL}" (agreements between two parties) or where it
          is required (public offerings). Never attached to connections between your own devices. It describes your own
          processing of the other side's data; the other side sees it read-only.
        </div>
        {loading && <div>Loading…</div>}
        {loadError && (
          <div role="alert" data-testid="privacy-editor-load-error" style={{ color: '#b91c1c' }}>
            {loadError}
          </div>
        )}
        {form && settings && (
          <>
            {draft.size > 0 && (
              <div data-testid="privacy-editor-draft" style={{ ...box, borderColor: '#f59e0b', background: '#fffbeb' }}>
                Fields marked "{NOT_CONFIGURED}" still hold draft values. You can save, but your privacy information cannot be
                attached until every field is configured.
              </div>
            )}
            {textField('controller_name')}
            {textField('privacy_contact')}
            {textField('objection_contact')}
            {selectField('purpose')}
            {selectField('legal_basis')}
            <fieldset style={{ ...box, margin: 0 }}>
              <legend style={{ fontSize: '11px', fontWeight: 600 }}>{PRIVACY_FIELD_LABELS.storage_period_basis}</legend>
              {(settings.lists.storage_period_basis ?? []).map((b) => (
                <label key={b} style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                  <input
                    type="radio"
                    name="privacy-storage-basis"
                    data-testid={`privacy-field-storage_period_basis-${b}`}
                    checked={form.storage_period_basis === b}
                    onChange={() => set('storage_period_basis', b as FormState['storage_period_basis'])}
                  />
                  {storageBasisLabel(b)}
                </label>
              ))}
              {form.storage_period_basis === 'connection_lifetime' ? (
                <div style={{ fontSize: '11px', opacity: 0.8 }}>
                  Data is kept while the connection exists and deleted after it is revoked.
                </div>
              ) : (
                <label style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span style={{ fontSize: '11px' }}>{PRIVACY_FIELD_LABELS.storage_period_days}</span>
                  <input
                    data-testid="privacy-field-storage_period_days"
                    type="number"
                    min={0}
                    max={settings.limits.storage_period_days_max}
                    step={1}
                    value={Number.isFinite(form.storage_period_days) ? form.storage_period_days : 0}
                    onChange={(e) => set('storage_period_days', Number(e.target.value))}
                    style={{ ...inputStyle(fieldError('storage_period_days')), width: '120px' }}
                  />
                </label>
              )}
              <div style={{ fontSize: '11px', opacity: 0.8, marginTop: '4px' }}>
                A storage period never ends or suspends the connection and never asks anyone to renew it.
              </div>
            </fieldset>
            {textField('notice_version')}
            {textField('notice_text', true)}
            <div style={{ fontSize: '11px' }}>
              Notice SHA-256 (computed): <code data-testid="privacy-computed-notice-hash">{settings.computed.notice_hash}</code>
            </div>
            {textField('terms_version')}
            {textField('terms_text', true)}
            <div style={{ fontSize: '11px' }}>
              Terms SHA-256 (computed; the terms text itself is not sent):{' '}
              <code data-testid="privacy-computed-terms-hash">{settings.computed.terms_hash}</code>
            </div>
            {saveError && (
              <div role="alert" data-testid="privacy-editor-save-error" style={{ color: '#b91c1c' }}>
                {saveError.message}
              </div>
            )}
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', justifyContent: 'flex-end' }}>
              {savedNote && (
                <span data-testid="privacy-editor-saved" style={{ fontSize: '12px', color: '#15803d' }}>
                  Saved.
                </span>
              )}
              <button type="button" onClick={onClose} style={buttonStyle}>
                Done
              </button>
              <button
                type="button"
                data-testid="privacy-editor-save"
                disabled={saving}
                onClick={() => void save()}
                style={{ ...buttonStyle, background: '#2563eb', color: '#fff', borderColor: '#2563eb' }}
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * Mount the editor in its own overlay (for the legacy Settings lightbox, which is not React).
 * Returns a function that closes it.
 */
export function openPrivacyOfferingEditorOverlay(opts: { onSaved?: (p: PrivacySettingsPayload) => void } = {}): () => void {
  const host = document.createElement('div')
  host.id = 'privacy-offering-editor-host'
  document.body.appendChild(host)
  const root = createRoot(host)
  const close = () => {
    root.unmount()
    host.remove()
  }
  root.render(<PrivacyOfferingEditor onClose={close} onSaved={opts.onSaved} />)
  return close
}

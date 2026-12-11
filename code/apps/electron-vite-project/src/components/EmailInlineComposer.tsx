/**
 * Inline plain-email composer for the Electron inbox (panel layout, not modal).
 * Send pipeline matches `EmailComposeOverlay`: `window.emailAccounts.sendEmail` + `EMAIL_SIGNATURE`.
 */

import { ExternalMailParkedNotice, isExternalMailParked } from '@ext/shared/email/ExternalMailParkedNotice'
import { useState, useRef, useEffect, useCallback, type CSSProperties } from 'react'
import { ConnectEmailLaunchSource } from '@ext/shared/email/connectEmailFlow'
import { EMAIL_SIGNATURE, type DraftAttachment } from './EmailComposeOverlay'
import { EmailAccountSelector } from './shared/EmailAccountSelector'
import './composer-layout.css'
import { useDraftRefineStore } from '../stores/useDraftRefineStore'
import { AiDraftContextRail } from './AiDraftContextRail'
import { ComposerAttachmentButton } from './ComposerAttachmentButton'
import { DraftRefineLabel } from './DraftRefineLabel'
import '../styles/dashboard-base.css'

export interface EmailInlineComposerProps {
  onClose: () => void
  onSent: () => void
  replyTo?: { to: string; subject: string; body: string; initialAttachments?: DraftAttachment[] } | null
}

const draftSurface: CSSProperties = {
  background: '#ffffff',
  color: '#0f172a',
  border: '1px solid #cbd5e1',
}

const draftFocusRing = '0 0 0 1px #6366f1'

function EmailInlineComposerConnected({ onClose, onSent, replyTo }: EmailInlineComposerProps) {
  const border = '1px solid #e2e8f0'
  const muted = '#64748b'
  // Use a dark-on-light palette matching the BEAP composer so the title and
  // close button are always sharp regardless of the host CSS variable theme.
  const textPrimary = '#0f172a'
  const hintOnRail = '#475569'

  const [to, setTo] = useState(replyTo?.to ?? '')
  const [subject, setSubject] = useState(replyTo?.subject ?? '')
  const [body, setBody] = useState(replyTo?.body ?? '')
  const [attachments, setAttachments] = useState<File[]>([])
  const [pathAttachments, setPathAttachments] = useState<DraftAttachment[]>(replyTo?.initialAttachments ?? [])
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null)
  const [accountsLoading, setAccountsLoading] = useState(true)
  const [isSending, setIsSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sendSuccess, setSendSuccess] = useState(false)
  const emailSuccessCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const connect = useDraftRefineStore((s) => s.connect)
  const disconnect = useDraftRefineStore((s) => s.disconnect)
  const connected = useDraftRefineStore((s) => s.connected)
  const refineTarget = useDraftRefineStore((s) => s.refineTarget)
  const updateDraftText = useDraftRefineStore((s) => s.updateDraftText)

  const handleFieldSelect = useCallback(
    (field: 'subject' | 'body') => {
      const target = field === 'subject' ? 'email-subject' : 'email'
      if (connected && refineTarget === target) {
        disconnect()
        return
      }
      if (field === 'subject') {
        connect(null, 'New Email', subject, setSubject, 'email-subject')
      } else {
        connect(null, 'New Email', body, setBody, 'email')
      }
    },
    [connected, refineTarget, disconnect, connect, subject, body],
  )

  const handleComposerClose = useCallback(() => {
    disconnect()
    onClose()
  }, [disconnect, onClose])

  useEffect(() => {
    if (!connected) return
    if (refineTarget === 'email') updateDraftText(body)
    else if (refineTarget === 'email-subject') updateDraftText(subject)
  }, [body, subject, connected, refineTarget, updateDraftText])

  useEffect(() => () => disconnect(), [disconnect])

  useEffect(() => {
    return () => {
      if (emailSuccessCloseTimerRef.current) {
        clearTimeout(emailSuccessCloseTimerRef.current)
        emailSuccessCloseTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (replyTo) {
      setTo(replyTo.to ?? '')
      setSubject(replyTo.subject ?? '')
      setBody(replyTo.body ?? '')
      setPathAttachments(replyTo.initialAttachments ?? [])
    }
  }, [replyTo])

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files) return
    setAttachments((prev) => [...prev, ...Array.from(files)])
    e.target.value = ''
  }

  const removeAttachment = (index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index))
  }

  const removePathAttachment = (index: number) => {
    setPathAttachments((prev) => prev.filter((_, i) => i !== index))
  }

  const handleSend = useCallback(async () => {
    setError(null)
    setSendSuccess(false)
    if (emailSuccessCloseTimerRef.current) {
      clearTimeout(emailSuccessCloseTimerRef.current)
      emailSuccessCloseTimerRef.current = null
    }
    const toTrimmed = to.trim()
    if (!toTrimmed) {
      setError('To is required')
      return
    }
    const accountId = selectedAccountId
    if (!accountId) {
      setError('No email account connected')
      return
    }
    if (typeof window.emailAccounts?.sendEmail !== 'function') {
      setError('Email send not available')
      return
    }
    setIsSending(true)
    try {
      const fullBody = body.trim() + EMAIL_SIGNATURE
      const emailAttachments: { filename: string; mimeType: string; contentBase64: string }[] = []

      for (const f of attachments) {
        const buf = await f.arrayBuffer()
        const base64 = btoa(String.fromCharCode(...new Uint8Array(buf)))
        const ext = f.name.split('.').pop()?.toLowerCase() ?? ''
        const mimeMap: Record<string, string> = {
          pdf: 'application/pdf',
          png: 'image/png',
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          gif: 'image/gif',
          webp: 'image/webp',
          doc: 'application/msword',
          docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          xls: 'application/vnd.ms-excel',
          xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          txt: 'text/plain',
        }
        emailAttachments.push({
          filename: f.name,
          mimeType: mimeMap[ext] ?? 'application/octet-stream',
          contentBase64: base64,
        })
      }

      if (window.emailInbox?.readFileForAttachment && pathAttachments.length > 0) {
        for (const pa of pathAttachments) {
          const res = await window.emailInbox.readFileForAttachment(pa.path)
          if (res?.ok && res?.data) {
            emailAttachments.push({
              filename: res.data.filename,
              mimeType: res.data.mimeType,
              contentBase64: res.data.contentBase64,
            })
          }
        }
      }

      const res = await window.emailAccounts.sendEmail(accountId, {
        to: toTrimmed
          .split(/[,;]/)
          .map((s) => s.trim())
          .filter(Boolean),
        subject: subject.trim() || '(No subject)',
        bodyText: fullBody,
        attachments: emailAttachments.length > 0 ? emailAttachments : undefined,
      })
      if (res.ok && res.data?.success) {
        setSendSuccess(true)
        emailSuccessCloseTimerRef.current = setTimeout(() => {
          emailSuccessCloseTimerRef.current = null
          setSendSuccess(false)
          setAttachments([])
          setPathAttachments([])
          onSent()
        }, 2000)
      } else {
        setError(res.error || 'Failed to send')
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to send')
    } finally {
      setIsSending(false)
    }
  }, [attachments, body, onSent, pathAttachments, selectedAccountId, subject, to])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault()
        void handleSend()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [handleSend])

  return (
    <div
      className="email-inline-composer"
      style={{
        background: '#f8fafc',
        color: textPrimary,
        fontFamily: 'inherit',
      }}
    >
      <div className="compose-grid" style={{ gap: 0 }}>
        <div className="composer-main-column" style={{ borderRight: border, background: '#f8fafc' }}>
          <div
            className="compose-field-fixed"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              borderBottom: border,
              background: '#ffffff',
            }}
          >
            <span style={{ fontSize: 16, fontWeight: 700, letterSpacing: '-0.02em', color: textPrimary }}>New Email</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                onClick={handleComposerClose}
                style={{
                  fontSize: 18,
                  lineHeight: 1,
                  padding: '4px 10px',
                  cursor: 'pointer',
                  background: '#ffffff',
                  border: '1px solid #cbd5e1',
                  borderRadius: 6,
                  color: textPrimary,
                }}
                aria-label="Close composer"
              >
                {'\u2715'}
              </button>
            </div>
          </div>

          <div className="composer-form-column">
            <div className="compose-field-fixed">
              <EmailAccountSelector
                selectedAccountId={selectedAccountId}
                onAccountChange={setSelectedAccountId}
                connectTheme="dark"
                connectLaunchSource={ConnectEmailLaunchSource.Inbox}
                onLoadingChange={setAccountsLoading}
              />
            </div>

            <div className="compose-field-fixed">
              <label style={{ fontSize: 11, fontWeight: 600, color: muted, display: 'block', marginBottom: 6 }}>To</label>
              <input
                type="text"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                placeholder="recipient@example.com (comma-separated allowed)"
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  fontSize: 13,
                  ...draftSurface,
                  borderRadius: 8,
                  outline: 'none',
                  boxSizing: 'border-box',
                }}
                onFocus={(e) => {
                  e.currentTarget.style.boxShadow = draftFocusRing
                }}
                onBlur={(e) => {
                  e.currentTarget.style.boxShadow = 'none'
                }}
              />
            </div>

            <div className="compose-field-fixed">
              <label style={{ fontSize: 11, fontWeight: 600, color: muted, display: 'block', marginBottom: 6 }}>
                <DraftRefineLabel active={connected && refineTarget === 'email-subject'}>Subject</DraftRefineLabel>
              </label>
              <input
                type="text"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                onClick={() => handleFieldSelect('subject')}
                placeholder="Subject"
                className={connected && refineTarget === 'email-subject' ? 'field-selected-for-ai' : undefined}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  fontSize: 13,
                  ...draftSurface,
                  borderRadius: 8,
                  outline: 'none',
                  boxSizing: 'border-box',
                }}
                onFocus={(e) => {
                  e.currentTarget.style.boxShadow = draftFocusRing
                }}
                onBlur={(e) => {
                  e.currentTarget.style.boxShadow = 'none'
                }}
              />
            </div>

            {/* Body only: label + textarea. Closes before Attachments (siblings below). */}
            <div
              className="composer-body-container email-body-field"
              style={{
                width: '100%',
              }}
            >
              <label
                className="compose-field-fixed"
                style={{ fontSize: 11, fontWeight: 600, color: muted, display: 'block', marginBottom: 6 }}
              >
                <DraftRefineLabel active={connected && refineTarget === 'email'}>Body</DraftRefineLabel>
              </label>
              <textarea
                data-compose-field="email-body"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                onClick={() => handleFieldSelect('body')}
                placeholder="Write your message…"
                rows={8}
                className={`email-body-textarea${connected && refineTarget === 'email' ? ' field-selected-for-ai' : ''}`}
                style={{
                  minHeight: '120px',
                  height: '200px',
                  resize: 'vertical',
                  width: '100%',
                  boxSizing: 'border-box',
                  padding: '10px',
                  fontSize: '13px',
                  lineHeight: '1.5',
                  outline: 'none',
                }}
                onFocus={(e) => {
                  if (!(connected && refineTarget === 'email')) e.currentTarget.style.boxShadow = draftFocusRing
                }}
                onBlur={(e) => {
                  e.currentTarget.style.boxShadow = 'none'
                }}
              />
            </div>

            <div className="compose-field-fixed">
              <label style={{ fontSize: 11, fontWeight: 600, color: muted, display: 'block', marginBottom: 6 }}>Attachments</label>
              <input ref={fileInputRef} type="file" multiple onChange={handleFileSelect} style={{ display: 'none' }} />
              <ComposerAttachmentButton label="Add attachments" onClick={() => fileInputRef.current?.click()} />
              {(attachments.length > 0 || pathAttachments.length > 0) && (
                <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {attachments.map((f, i) => (
                    <span
                      key={`file-${i}-${f.name}`}
                      style={{
                        fontSize: 11,
                        padding: '4px 8px',
                        background: 'rgba(255,255,255,0.08)',
                        borderRadius: 6,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      {f.name}
                      <button type="button" onClick={() => removeAttachment(i)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: muted, fontSize: 14 }}>
                        ×
                      </button>
                    </span>
                  ))}
                  {pathAttachments.map((pa, i) => (
                    <span
                      key={`path-${i}-${pa.path}`}
                      style={{
                        fontSize: 11,
                        padding: '4px 8px',
                        background: 'rgba(255,255,255,0.08)',
                        borderRadius: 6,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      {pa.name}
                      <span style={{ fontSize: 10, opacity: 0.8 }}>{Math.round(pa.size / 1024)} KB</span>
                      <button type="button" onClick={() => removePathAttachment(i)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: muted, fontSize: 14 }}>
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="compose-field-fixed">
              <div style={{ fontSize: 11, fontWeight: 600, color: muted, marginBottom: 6 }}>Signature (appended on send)</div>
              <pre
                style={{
                  fontSize: 11,
                  color: '#334155',
                  background: '#f8fafc',
                  padding: 10,
                  borderRadius: 8,
                  margin: 0,
                  whiteSpace: 'pre-wrap',
                  border: '1px solid #e2e8f0',
                  fontFamily: 'inherit',
                }}
              >
                {EMAIL_SIGNATURE.trim()}
              </pre>
            </div>

            {sendSuccess && (
              <div
                className="compose-field-fixed"
                style={{
                  background: '#dcfce7',
                  color: '#166534',
                  border: '1px solid #86efac',
                  borderRadius: 6,
                  padding: '10px 16px',
                  fontSize: 13,
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                Email sent successfully
              </div>
            )}

            {error && (
              <div className="compose-field-fixed" style={{ fontSize: 13, color: '#f87171' }}>
                {error}
              </div>
            )}

            <div className="compose-field-fixed" style={{ display: 'flex', gap: 10, marginTop: 4 }}>
              <button
                type="button"
                onClick={() => void handleSend()}
                disabled={isSending || sendSuccess || accountsLoading || !selectedAccountId}
                style={{
                  padding: '12px 20px',
                  fontSize: 14,
                  fontWeight: 700,
                  background: '#2563eb',
                  border: 'none',
                  borderRadius: 8,
                  color: '#fff',
                  cursor: isSending || !selectedAccountId ? 'not-allowed' : 'pointer',
                  opacity: isSending || !selectedAccountId ? 0.6 : 1,
                }}
              >
                {isSending ? 'Sending…' : 'Send'}
              </button>
              <button
                type="button"
                onClick={handleComposerClose}
                style={{
                  padding: '12px 16px',
                  fontSize: 14,
                  borderRadius: 8,
                  border,
                  background: 'transparent',
                  color: textPrimary,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>

        <aside
          style={{
            padding: '18px 16px',
            fontSize: 12,
            lineHeight: 1.55,
            color: hintOnRail,
            overflowY: 'auto',
            minWidth: 0,
            minHeight: 0,
            borderLeft: border,
            background: '#f8fafc',
          }}
        >
          <AiDraftContextRail
            footer={
              <>
                <p style={{ margin: '0 0 10px', fontSize: 12, color: hintOnRail }}>
                  Files added in the main column attach to the outgoing email, not the AI context list above.
                </p>
                <p style={{ margin: '0 0 10px', color: hintOnRail }}>The signature block is appended automatically when you send.</p>
                <p style={{ margin: 0, color: hintOnRail }}>
                  Click Subject or Body to target the top chat bar for AI refinement; click the same field again to disconnect.
                </p>
              </>
            }
          />
        </aside>
      </div>
    </div>
  )
}

/** EXTERNAL_MAIL_PARKED: the mail-account UI is replaced by a notice. */
export function EmailInlineComposer(props: EmailInlineComposerProps) {
  if (isExternalMailParked()) return <ExternalMailParkedNotice />
  return <EmailInlineComposerConnected {...props} />
}

export default EmailInlineComposer

/**
 * Vault screens for the two kinds of vault: create (with the recovery key offer), select / open /
 * unlock, and the per-vault settings (kind, auto-lock, recovery key).
 *
 *   Standard         opens when the user signs in on this device; no password; no timer.
 *   Extra protected  own password; locks automatically (or only when the app closes).
 *
 * Every explanation is one sentence. Secrets typed here (passwords, recovery keys) go only into
 * the API call; they are never logged or stored by this module.
 */
import * as vaultAPI from './api'
import type { VaultKind } from './api'

export interface VaultNav {
  toDashboard: () => void
  toUnlock: () => void
  toCreate: () => void
}

type VaultRow = {
  id: string
  name: string
  created: number
  kind?: VaultKind
  plain_file?: boolean
  needs_recovery_key?: boolean
  has_recovery_key?: boolean
}

function osProfileName(): string {
  return /Win/i.test(navigator.platform || navigator.userAgent) ? 'your Windows profile' : 'your operating system account'
}

export const VAULT_TEXT = {
  standard: 'Opens when you sign in on this device. Recommended.',
  extra: 'Own password and automatic locking. For highly sensitive data, or if other people can use this computer.',
  noProtection: 'This computer offers no protected key storage, so only an extra protected vault can be created here.',
  plainFile: 'This vault was created by an earlier test build and cannot be opened by this version.',
  noPasswordReset: 'There is no way to reset this password, so a lost password means the vault cannot be opened.',
  recoveryOffer: () =>
    `A recovery key opens this vault on another device or after a reset of ${osProfileName()}.`,
  recoveryShownOnce: 'It is shown only now and is not stored anywhere, so keep it somewhere safe.',
  recoverySkipWarning: () =>
    `Without a recovery key this vault cannot be opened on another device or after a reset of ${osProfileName()}.`,
  needsRecovery: 'This vault has no usable key on this device for this account, so open it with its recovery key.',
  cannotOpenHere: 'This vault cannot be opened on this device any more.',
  toStandard: 'The vault will open when you sign in on this device, and its password will no longer be used.',
  toExtra: 'After this change the vault opens only with its password, and a forgotten password cannot be recovered.',
}

const S = {
  card: 'background:rgba(var(--wrv-accent-rgb),0.04);border:1px solid rgba(var(--wrv-accent-rgb),0.15);border-radius:12px;padding:24px;text-align:left;',
  label: 'display:block;font-size:13px;font-weight:600;margin-bottom:8px;color:var(--wrv-text);',
  input: 'width:100%;padding:12px 14px;border:1px solid var(--wrv-border-accent);border-radius:8px;background:var(--wrv-bg-card);color:var(--wrv-text);font-size:15px;margin-bottom:16px;box-sizing:border-box;display:block;',
  primary: 'width:100%;padding:13px;background:var(--wrv-btn-primary);border:none;border-radius:8px;color:#fff;font-size:15px;font-weight:600;cursor:pointer;',
  secondary: 'width:100%;padding:10px;background:rgba(var(--wrv-accent-rgb),0.15);border:1px solid rgba(var(--wrv-accent-rgb),0.30);border-radius:6px;color:var(--wrv-header-sub);font-size:13px;cursor:pointer;',
  note: 'font-size:13px;color:var(--wrv-text-2);line-height:1.6;margin:0 0 16px 0;',
  error: 'display:none;background:rgba(255,59,48,0.1);border:1px solid var(--wrv-danger-border);padding:10px 12px;border-radius:8px;margin-bottom:16px;color:var(--wrv-danger);font-size:13px;',
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

/**
 * What the open area shows for a standard vault: the open button, the recovery-key field, or the
 * sentence that it cannot be opened here. `force` comes from an open attempt that found no usable
 * device key (the device key file may exist but not be unwrappable by this OS account).
 */
export function standardOpenView(
  v: Pick<VaultRow, 'needs_recovery_key' | 'has_recovery_key'>,
  force: false | 'recovery' | 'cannotOpen' = false,
): 'open' | 'recovery' | 'cannotOpen' {
  if (force === 'cannotOpen') return 'cannotOpen'
  if (force === 'recovery') return 'recovery'
  if (!v.needs_recovery_key) return 'open'
  return v.has_recovery_key === false ? 'cannotOpen' : 'recovery'
}

function showError(el: HTMLElement | null, err: unknown): void {
  if (!el) return
  el.textContent = (err as any)?.message || String(err || 'Something went wrong.')
  el.style.display = 'block'
}

function hideModeToggle(): void {
  const modeToggle = document.getElementById('wrv-mode-toggle')
  if (modeToggle) modeToggle.style.display = 'none'
}

// ── Create ────────────────────────────────────────────────────────────────────

export async function renderCreateVault(container: HTMLElement, nav: VaultNav): Promise<void> {
  hideModeToggle()
  let protectedStorage = true
  try {
    const status = await vaultAPI.getVaultStatus()
    protectedStorage = status.deviceProtectionAvailable !== false
  } catch {
    /* the server refuses a standard vault itself when it cannot protect it */
  }

  const kindOption = (kind: VaultKind, title: string, text: string, checked: boolean, disabled: boolean) => `
    <label style="display:flex;gap:12px;align-items:flex-start;padding:14px;border:1px solid var(--wrv-border-accent);border-radius:10px;margin-bottom:10px;cursor:${disabled ? 'not-allowed' : 'pointer'};opacity:${disabled ? '0.5' : '1'};">
      <input type="radio" name="vault-kind" value="${kind}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''} style="margin-top:3px;"/>
      <span><strong style="display:block;color:var(--wrv-text);font-size:14px;">${title}</strong>
      <span style="font-size:13px;color:var(--wrv-text-2);">${text}</span></span>
    </label>`

  container.innerHTML = `
    <div style="max-width:520px;margin:40px auto;">
      <div style="text-align:center;font-size:56px;margin-bottom:12px;">🔐</div>
      <h2 style="text-align:center;font-size:26px;font-weight:700;margin:0 0 24px 0;color:var(--wrv-text);">Create a vault</h2>
      <div style="${S.card}">
        <label style="${S.label}" for="vault-create-name">Vault name</label>
        <input type="text" id="vault-create-name" placeholder="e.g. Personal, Work" style="${S.input}"/>
        <div style="${S.label}">Kind of vault</div>
        ${kindOption('standard', 'Standard', VAULT_TEXT.standard, protectedStorage, !protectedStorage)}
        ${kindOption('extra_protected', '🔒 Extra protected', VAULT_TEXT.extra, !protectedStorage, false)}
        ${protectedStorage ? '' : `<p id="vault-no-protection" style="${S.note}">${VAULT_TEXT.noProtection}</p>`}
        <div id="vault-create-password-block" style="display:${protectedStorage ? 'none' : 'block'};margin-top:16px;">
          <label style="${S.label}" for="vault-create-password">Password (at least 12 characters)</label>
          <input type="password" id="vault-create-password" autocomplete="new-password" style="${S.input}"/>
          <label style="${S.label}" for="vault-create-confirm">Repeat password</label>
          <input type="password" id="vault-create-confirm" autocomplete="new-password" style="${S.input}"/>
          <p style="${S.note}">${VAULT_TEXT.noPasswordReset}</p>
          <label style="display:flex;gap:10px;align-items:flex-start;font-size:13px;color:var(--wrv-text);margin-bottom:16px;cursor:pointer;">
            <input type="checkbox" id="vault-create-ack" style="margin-top:2px;"/> I have stored this password safely.
          </label>
        </div>
        <div id="vault-create-error" style="${S.error}"></div>
        <button id="vault-create-btn" class="wrv-btn-primary" style="${S.primary}">Create vault</button>
      </div>
    </div>`

  const q = <T extends HTMLElement>(sel: string) => container.querySelector(sel) as T
  const pwBlock = q<HTMLElement>('#vault-create-password-block')
  const errorDiv = q<HTMLElement>('#vault-create-error')
  const btn = q<HTMLButtonElement>('#vault-create-btn')
  const selectedKind = (): VaultKind =>
    ((container.querySelector('input[name="vault-kind"]:checked') as HTMLInputElement | null)?.value as VaultKind) ||
    'standard'
  container.querySelectorAll('input[name="vault-kind"]').forEach((r) =>
    r.addEventListener('change', () => {
      pwBlock.style.display = selectedKind() === 'extra_protected' ? 'block' : 'none'
      errorDiv.style.display = 'none'
    }),
  )

  btn.addEventListener('click', async () => {
    errorDiv.style.display = 'none'
    const name = q<HTMLInputElement>('#vault-create-name').value.trim()
    const kind = selectedKind()
    if (!name) return showError(errorDiv, 'Please enter a vault name.')
    let password: string | null = null
    if (kind === 'extra_protected') {
      password = q<HTMLInputElement>('#vault-create-password').value
      if (password.length < 12) return showError(errorDiv, 'The password needs at least 12 characters.')
      if (password !== q<HTMLInputElement>('#vault-create-confirm').value) return showError(errorDiv, 'The passwords do not match.')
      if (!q<HTMLInputElement>('#vault-create-ack').checked) return showError(errorDiv, 'Please confirm that you stored the password safely.')
    }
    btn.disabled = true
    btn.textContent = 'Creating…'
    container.dataset.wrvScreen = 'busy'
    try {
      await vaultAPI.createVault(password, name, undefined, kind)
      password = null
      if (kind === 'standard') renderRecoveryKeyOffer(container, nav, 'create')
      else nav.toDashboard()
    } catch (err) {
      container.dataset.wrvScreen = 'locked'
      showError(errorDiv, err)
      btn.disabled = false
      btn.textContent = 'Create vault'
    }
  })
}

// ── Recovery key (standard vaults) ────────────────────────────────────────────

/** Offer a recovery key: create it (shown once) or skip after one clear sentence. */
export function renderRecoveryKeyOffer(container: HTMLElement, nav: VaultNav, context: 'create' | 'settings'): void {
  const done = () => nav.toDashboard()
  container.dataset.wrvScreen = 'recovery'
  container.innerHTML = `
    <div style="max-width:520px;margin:40px auto;">
      <h2 style="text-align:center;font-size:24px;font-weight:700;margin:0 0 20px 0;color:var(--wrv-text);">Recovery key</h2>
      <div id="recovery-body" style="${S.card}">
        <p style="${S.note}">${VAULT_TEXT.recoveryOffer()}</p>
        <div id="recovery-error" style="${S.error}"></div>
        <button id="recovery-create-btn" class="wrv-btn-primary" style="${S.primary};margin-bottom:10px;">Create recovery key</button>
        <button id="recovery-skip-btn" style="${S.secondary}">${context === 'create' ? 'Skip' : 'Cancel'}</button>
      </div>
    </div>`
  const body = container.querySelector('#recovery-body') as HTMLElement
  const errorDiv = container.querySelector('#recovery-error') as HTMLElement

  container.querySelector('#recovery-skip-btn')?.addEventListener('click', () => {
    if (context !== 'create') return done()
    body.innerHTML = `
      <p style="${S.note}">${VAULT_TEXT.recoverySkipWarning()}</p>
      <button id="recovery-skip-confirm" style="${S.secondary};margin-bottom:10px;">Skip anyway</button>
      <button id="recovery-back" class="wrv-btn-primary" style="${S.primary}">Back</button>`
    body.querySelector('#recovery-skip-confirm')?.addEventListener('click', done)
    body.querySelector('#recovery-back')?.addEventListener('click', () => renderRecoveryKeyOffer(container, nav, context))
  })

  container.querySelector('#recovery-create-btn')?.addEventListener('click', async (e) => {
    const b = e.currentTarget as HTMLButtonElement
    b.disabled = true
    try {
      const key = await vaultAPI.createRecoveryKey()
      body.innerHTML = `
        <p style="${S.note}">${VAULT_TEXT.recoveryShownOnce}</p>
        <div id="recovery-key-text" style="font-family:monospace;font-size:16px;letter-spacing:1px;word-break:break-all;padding:14px;background:var(--wrv-bg-input);border:1px solid var(--wrv-border-accent);border-radius:8px;margin-bottom:12px;user-select:all;"></div>
        <button id="recovery-copy" style="${S.secondary};margin-bottom:16px;">Copy</button>
        <label style="display:flex;gap:10px;align-items:flex-start;font-size:13px;color:var(--wrv-text);margin-bottom:16px;cursor:pointer;">
          <input type="checkbox" id="recovery-saved" style="margin-top:2px;"/> I have saved the recovery key.
        </label>
        <button id="recovery-continue" class="wrv-btn-primary" disabled style="${S.primary};opacity:0.5;">Continue</button>`
      ;(body.querySelector('#recovery-key-text') as HTMLElement).textContent = key
      body.querySelector('#recovery-copy')?.addEventListener('click', () => {
        void navigator.clipboard?.writeText(key).catch(() => undefined)
      })
      const cont = body.querySelector('#recovery-continue') as HTMLButtonElement
      body.querySelector('#recovery-saved')?.addEventListener('change', (ev) => {
        const ok = (ev.target as HTMLInputElement).checked
        cont.disabled = !ok
        cont.style.opacity = ok ? '1' : '0.5'
      })
      cont.addEventListener('click', () => {
        const el = body.querySelector('#recovery-key-text') as HTMLElement | null
        if (el) el.textContent = ''
        done()
      })
    } catch (err) {
      b.disabled = false
      showError(errorDiv, err)
    }
  })
}

// ── Select / open / unlock ────────────────────────────────────────────────────

export async function renderVaultSelect(container: HTMLElement, nav: VaultNav): Promise<void> {
  hideModeToggle()
  let vaults: VaultRow[] = []
  let preselect: string | null = null
  let loadError: unknown = null
  try {
    const status = await vaultAPI.getVaultStatus()
    vaults = (status.availableVaults || []) as VaultRow[]
    preselect = status.lastActiveVaultId || status.currentVaultId || null
  } catch (err) {
    loadError = err
  }
  if (!preselect || !vaults.some((v) => v.id === preselect)) preselect = vaults[0]?.id ?? null

  container.innerHTML = `
    <div style="max-width:460px;margin:70px auto;">
      <div style="text-align:center;font-size:56px;margin-bottom:12px;">🗄️</div>
      <h2 style="text-align:center;font-size:26px;font-weight:700;margin:0 0 24px 0;color:var(--wrv-text);">Open a vault</h2>
      <div style="${S.card}">
        ${
          vaults.length > 0
            ? `<label style="${S.label}" for="vault-select">Vault</label>
        <select id="vault-select" style="${S.input};cursor:pointer;">
          ${vaults
            .map(
              (v) =>
                `<option value="${esc(v.id)}" ${v.id === preselect ? 'selected' : ''}>${v.kind === 'extra_protected' ? '🔒 ' : ''}${esc(v.name || v.id)}${v.plain_file ? ' (earlier test build)' : ''}</option>`,
            )
            .join('')}
        </select>
        <div id="vault-open-area"></div>`
            : `<p style="${S.note}">There is no vault for this account yet.</p>`
        }
        <div id="vault-unlock-error" style="${S.error}"></div>
        <div style="border-top:1px solid rgba(var(--wrv-accent-rgb),0.15);padding-top:16px;margin-top:8px;">
          <button id="vault-create-new-btn" style="${S.secondary}">Create new vault</button>
        </div>
      </div>
    </div>`

  const errorDiv = container.querySelector('#vault-unlock-error') as HTMLElement
  if (loadError) showError(errorDiv, loadError)
  container.querySelector('#vault-create-new-btn')?.addEventListener('click', () => nav.toCreate())
  const select = container.querySelector('#vault-select') as HTMLSelectElement | null
  const area = container.querySelector('#vault-open-area') as HTMLElement | null
  if (!select || !area) return

  /** `force` comes from an open attempt that found no usable device key here. */
  const renderArea = (force: false | 'recovery' | 'cannotOpen' = false) => {
    errorDiv.style.display = 'none'
    const v = vaults.find((x) => x.id === select.value)
    if (!v) {
      area.innerHTML = ''
      return
    }
    if (v.plain_file) {
      area.innerHTML = `<p style="${S.note}">${VAULT_TEXT.plainFile}</p>`
      return
    }
    const view = v.kind === 'standard' ? standardOpenView(v, force) : null
    if (view === 'cannotOpen') {
      area.innerHTML = `<p style="${S.note}">${VAULT_TEXT.cannotOpenHere}</p>`
      return
    }
    if (view === 'recovery') {
      area.innerHTML = `
        <p style="${S.note}">${VAULT_TEXT.needsRecovery}</p>
        <label style="${S.label}" for="vault-recovery-input">Recovery key</label>
        <input type="text" id="vault-recovery-input" autocomplete="off" spellcheck="false" style="${S.input};font-family:monospace;"/>
        <button id="vault-recovery-btn" class="wrv-btn-primary" style="${S.primary}">Open with recovery key</button>`
      const input = area.querySelector('#vault-recovery-input') as HTMLInputElement
      const btn = area.querySelector('#vault-recovery-btn') as HTMLButtonElement
      const go = async () => {
        if (!input.value.trim()) return showError(errorDiv, 'Please enter the recovery key.')
        btn.disabled = true
        container.dataset.wrvScreen = 'busy'
        try {
          await vaultAPI.unlockWithRecoveryKey(input.value, v.id)
          input.value = ''
          nav.toDashboard()
        } catch (err) {
          container.dataset.wrvScreen = 'locked'
          btn.disabled = false
          showError(errorDiv, err)
        }
      }
      btn.addEventListener('click', go)
      input.addEventListener('keydown', (e) => e.key === 'Enter' && void go())
      return
    }
    if (v.kind === 'standard') {
      area.innerHTML = `
        <p style="${S.note}">${VAULT_TEXT.standard}</p>
        <button id="vault-open-btn" class="wrv-btn-primary" style="${S.primary}">Open vault</button>`
      const btn = area.querySelector('#vault-open-btn') as HTMLButtonElement
      btn.addEventListener('click', async () => {
        btn.disabled = true
        container.dataset.wrvScreen = 'busy'
        try {
          await vaultAPI.openStandardVault(v.id)
          nav.toDashboard()
        } catch (err: any) {
          container.dataset.wrvScreen = 'locked'
          btn.disabled = false
          if (err?.code === 'ERR_VAULT_DEVICE_COPY_MISSING') {
            renderArea('recovery')
            return
          }
          if (err?.code === 'ERR_VAULT_CANNOT_OPEN_HERE') {
            renderArea('cannotOpen')
            return
          }
          showError(errorDiv, err)
        }
      })
      return
    }
    // Extra protected: ask for its password.
    area.innerHTML = `
      <label style="${S.label}" for="vault-unlock-password">Password</label>
      <input type="password" id="vault-unlock-password" autocomplete="current-password" style="${S.input}"/>
      <button id="vault-unlock-btn" class="wrv-btn-primary" style="${S.primary}">Unlock</button>`
    const input = area.querySelector('#vault-unlock-password') as HTMLInputElement
    const btn = area.querySelector('#vault-unlock-btn') as HTMLButtonElement
    const go = async () => {
      if (!input.value) return showError(errorDiv, 'Please enter the password.')
      btn.disabled = true
      container.dataset.wrvScreen = 'busy'
      try {
        await vaultAPI.unlockVault(input.value, v.id)
        input.value = ''
        nav.toDashboard()
      } catch (err) {
        container.dataset.wrvScreen = 'locked'
        btn.disabled = false
        showError(errorDiv, err)
      }
    }
    btn.addEventListener('click', go)
    input.addEventListener('keydown', (e) => e.key === 'Enter' && void go())
    input.focus()
  }
  select.addEventListener('change', () => renderArea())
  renderArea()
}

// ── Settings: kind, auto-lock, recovery key ───────────────────────────────────

const AUTO_LOCK_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 5, label: '5 minutes' },
  { value: 15, label: '15 minutes' },
  { value: 30, label: '30 minutes' },
  { value: 60, label: '1 hour' },
  { value: 180, label: '3 hours' },
  { value: 720, label: '12 hours' },
  { value: 1440, label: '24 hours' },
  { value: 0, label: 'Never (only when the app closes)' },
]

/** Fill `el` with the open vault's kind, its auto-lock setting (extra protected) or recovery key (standard). */
export async function renderVaultKindSettings(el: HTMLElement, container: HTMLElement, nav: VaultNav): Promise<void> {
  let status: Awaited<ReturnType<typeof vaultAPI.getVaultStatus>>
  try {
    status = await vaultAPI.getVaultStatus()
  } catch (err) {
    el.innerHTML = `<div style="${S.error};display:block;"></div>`
    showError(el.firstElementChild as HTMLElement, err)
    return
  }
  const kind: VaultKind = status.vaultKind === 'standard' ? 'standard' : 'extra_protected'
  const canStandard = status.deviceProtectionAvailable !== false

  el.innerHTML = `
    <h3 style="font-size:16px;font-weight:600;margin:0 0 12px 0;color:var(--wrv-text);">Kind of vault</h3>
    <p style="${S.note}"><strong>${kind === 'standard' ? 'Standard' : '🔒 Extra protected'}</strong> — ${kind === 'standard' ? VAULT_TEXT.standard : VAULT_TEXT.extra}</p>
    ${
      kind === 'extra_protected'
        ? `<label style="${S.label}" for="vault-autolock-select">Lock automatically after</label>
      <select id="vault-autolock-select" style="${S.input};cursor:pointer;">
        ${AUTO_LOCK_OPTIONS.map((o) => `<option value="${o.value}">${o.label}</option>`).join('')}
      </select>`
        : `<p style="${S.note}">${status.hasRecoveryKey ? 'This vault has a recovery key.' : 'This vault has no recovery key.'}</p>
      <button id="vault-recovery-settings-btn" style="${S.secondary};margin-bottom:12px;">${status.hasRecoveryKey ? 'Replace recovery key' : 'Create recovery key'}</button>`
    }
    <div id="vault-kind-change"></div>
    <div id="vault-kind-error" style="${S.error}"></div>`

  const errorDiv = el.querySelector('#vault-kind-error') as HTMLElement
  const autolock = el.querySelector('#vault-autolock-select') as HTMLSelectElement | null
  if (autolock) {
    const current = Number(status.autoLockMinutes ?? 30)
    if (!AUTO_LOCK_OPTIONS.some((o) => o.value === current)) {
      const o = document.createElement('option')
      o.value = String(current)
      o.textContent = `${current} minutes`
      autolock.appendChild(o)
    }
    autolock.value = String(current)
    autolock.addEventListener('change', async () => {
      try {
        await vaultAPI.updateSettings({ autoLockMinutes: parseInt(autolock.value, 10) })
      } catch (err) {
        showError(errorDiv, err)
      }
    })
  }
  el.querySelector('#vault-recovery-settings-btn')?.addEventListener('click', () => renderRecoveryKeyOffer(container, nav, 'settings'))

  const change = el.querySelector('#vault-kind-change') as HTMLElement
  const target: VaultKind = kind === 'standard' ? 'extra_protected' : 'standard'
  if (target === 'standard' && !canStandard) {
    change.innerHTML = `<p style="${S.note}">${VAULT_TEXT.noProtection}</p>`
    return
  }
  change.innerHTML = `<button id="vault-kind-change-btn" style="${S.secondary}">${target === 'standard' ? 'Change to Standard' : 'Change to Extra protected'}</button>`
  change.querySelector('#vault-kind-change-btn')?.addEventListener('click', () => {
    change.innerHTML =
      target === 'standard'
        ? `<p style="${S.note}">${VAULT_TEXT.toStandard}</p>
        <label style="${S.label}" for="vault-kind-current">Current password</label>
        <input type="password" id="vault-kind-current" autocomplete="current-password" style="${S.input}"/>
        <button id="vault-kind-confirm" class="wrv-btn-primary" style="${S.primary}">Change to Standard</button>`
        : `<p style="${S.note}">${VAULT_TEXT.toExtra}</p>
        <label style="${S.label}" for="vault-kind-new">New password (at least 12 characters)</label>
        <input type="password" id="vault-kind-new" autocomplete="new-password" style="${S.input}"/>
        <label style="${S.label}" for="vault-kind-repeat">Repeat password</label>
        <input type="password" id="vault-kind-repeat" autocomplete="new-password" style="${S.input}"/>
        <button id="vault-kind-confirm" class="wrv-btn-primary" style="${S.primary}">Change to Extra protected</button>`
    const confirm = change.querySelector('#vault-kind-confirm') as HTMLButtonElement
    confirm.addEventListener('click', async () => {
      errorDiv.style.display = 'none'
      const opts: { currentPassword?: string; newPassword?: string } = {}
      if (target === 'standard') {
        opts.currentPassword = (change.querySelector('#vault-kind-current') as HTMLInputElement).value
        if (!opts.currentPassword) return showError(errorDiv, 'Please enter the current password.')
      } else {
        opts.newPassword = (change.querySelector('#vault-kind-new') as HTMLInputElement).value
        if (opts.newPassword.length < 12) return showError(errorDiv, 'The password needs at least 12 characters.')
        if (opts.newPassword !== (change.querySelector('#vault-kind-repeat') as HTMLInputElement).value) {
          return showError(errorDiv, 'The passwords do not match.')
        }
      }
      confirm.disabled = true
      container.dataset.wrvScreen = 'busy'
      try {
        await vaultAPI.changeVaultKind(target, opts)
        container.dataset.wrvScreen = 'dashboard'
        if (target === 'standard') renderRecoveryKeyOffer(container, nav, 'create')
        else await renderVaultKindSettings(el, container, nav)
      } catch (err) {
        container.dataset.wrvScreen = 'dashboard'
        confirm.disabled = false
        showError(errorDiv, err)
      }
    })
  })
}

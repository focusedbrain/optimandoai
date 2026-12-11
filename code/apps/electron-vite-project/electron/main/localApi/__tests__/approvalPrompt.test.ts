import fs from 'fs'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  APPROVAL_NOTIFICATION_TITLE,
  bringWindowToFront,
  createApprovalPrompter,
  createApprovedExtensionsWindow,
  type ApprovalWindowDeps,
  type PromptWindowLike,
} from '../approvalPrompt'

const EXT_A = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'

type FakeWindow = PromptWindowLike & {
  calls: string[]
  options: Record<string, unknown>
  url: string
  navigate(url: string): boolean
  fire(event: string): void
}

function fakeWindow(options: Record<string, unknown>, init: { visible?: boolean; minimized?: boolean } = {}): FakeWindow {
  const listeners = new Map<string, Array<() => void>>()
  let navListener: ((e: { preventDefault(): void }, url: string) => void) | null = null
  let visible = init.visible ?? false
  let minimized = init.minimized ?? false
  let destroyed = false
  const w: FakeWindow = {
    calls: [],
    options,
    url: '',
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    isVisible: () => visible,
    restore: () => {
      w.calls.push('restore')
      minimized = false
    },
    show: () => {
      w.calls.push('show')
      visible = true
    },
    focus: () => {
      w.calls.push('focus')
    },
    moveTop: () => {
      w.calls.push('moveTop')
    },
    setAlwaysOnTop: (flag: boolean) => {
      w.calls.push(`alwaysOnTop:${flag}`)
    },
    flashFrame: (flag: boolean) => {
      w.calls.push(`flash:${flag}`)
    },
    close: () => {
      w.calls.push('close')
      destroyed = true
      w.fire('closed')
    },
    once: (event: string, fn: () => void) => {
      const wrapped = () => {
        listeners.set(event, (listeners.get(event) ?? []).filter((f) => f !== wrapped))
        fn()
      }
      listeners.set(event, [...(listeners.get(event) ?? []), wrapped])
    },
    on: (event: string, fn: () => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), fn])
    },
    loadURL: async (url: string) => {
      w.url = url
    },
    webContents: {
      on: (_event: 'will-navigate', fn: (e: { preventDefault(): void }, url: string) => void) => {
        navListener = fn
      },
      setWindowOpenHandler: () => {},
    },
    navigate(url: string) {
      let prevented = false
      navListener?.({ preventDefault: () => (prevented = true) }, url)
      return prevented
    },
    fire(event: string) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn()
    },
  }
  return w
}

function setup(main: FakeWindow | null = null) {
  const created: FakeWindow[] = []
  const notifications: Array<{ title: string; body: string; onClick: () => void }> = []
  const deps: ApprovalWindowDeps = {
    createWindow: (options) => {
      const w = fakeWindow(options)
      created.push(w)
      return w
    },
    getMainWindow: () => main,
    notify: (n) => notifications.push(n),
  }
  return { deps, created, notifications, prompter: createApprovalPrompter(deps) }
}

/** The decision form's action URL with the nonce embedded in the page. */
function decisionUrl(w: FakeWindow, d: 'allow' | 'deny'): string {
  const html = decodeURIComponent(w.url.slice('data:text/html;charset=utf-8,'.length))
  const nonce = /name="n" value="([0-9a-f]+)"/.exec(html)?.[1]
  return `https://wrdesk-approval.invalid/decide?n=${nonce}&d=${d}`
}

const FRONT = ['show', 'alwaysOnTop:true', 'moveTop', 'show', 'focus', 'flash:true']

describe('approval window', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('without a visible main window: own always-on-top window, brought to front when ready, notification raised', () => {
    const { prompter, created, notifications } = setup(null)
    const onShown = vi.fn()
    void prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown })
    expect(created).toHaveLength(1)
    const w = created[0]
    expect(w.options.parent).toBeUndefined()
    expect(w.options.alwaysOnTop).toBe(true)
    expect(w.options.show).toBe(false)
    expect((w.options.webPreferences as Record<string, unknown>).javascript).toBe(false)
    expect((w.options.webPreferences as Record<string, unknown>).sandbox).toBe(true)
    w.fire('ready-to-show')
    expect(w.calls).toEqual(FRONT)
    expect(onShown).toHaveBeenCalledTimes(1)
    expect(notifications).toHaveLength(1)
    expect(notifications[0].title).toBe(APPROVAL_NOTIFICATION_TITLE)
  })

  it('with a visible main window: modal child; a minimized main window is restored first', () => {
    const main = fakeWindow({}, { visible: true, minimized: true })
    const { prompter, created } = setup(main)
    void prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    expect(main.calls.slice(0, 1)).toEqual(['restore'])
    expect(created[0].options.parent).toBe(main)
    expect(created[0].options.modal).toBe(true)
  })

  it('a hidden main window is not used as parent (its child could not be seen)', () => {
    const main = fakeWindow({}, { visible: false })
    const { prompter, created } = setup(main)
    void prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    expect(created[0].options.parent).toBeUndefined()
  })

  it('shows even if ready-to-show never fires', () => {
    vi.useFakeTimers()
    const { prompter, created } = setup(null)
    void prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    vi.advanceTimersByTime(1500)
    expect(created[0].calls).toEqual(FRONT)
  })

  it('Allow resolves allow and closes the window; navigation is always cancelled', async () => {
    const { prompter, created } = setup(null)
    const r = prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    const w = created[0]
    expect(w.navigate('https://example.org/')).toBe(true)
    expect(w.navigate('https://wrdesk-approval.invalid/decide?n=wrong&d=allow')).toBe(true)
    expect(w.navigate(decisionUrl(w, 'allow'))).toBe(true)
    expect(await r).toBe('allow')
    expect(w.calls).toContain('close')
  })

  it('closing the window without a choice is a denial', async () => {
    const { prompter, created } = setup(null)
    const r = prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    created[0].close()
    expect(await r).toBe('deny')
  })

  it('a second open for the same origin re-focuses the existing window instead of stacking', () => {
    const { prompter, created } = setup(null)
    const a = prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    created[0].fire('ready-to-show')
    created[0].calls.length = 0
    const b = prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    expect(created).toHaveLength(1)
    expect(b).toBe(a)
    expect(created[0].calls).toEqual(['alwaysOnTop:true', 'moveTop', 'show', 'focus', 'flash:true'])
  })

  it('clicking the notification focuses the dialog; focus() and close() act on the open window', () => {
    const { prompter, created, notifications } = setup(null)
    void prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    created[0].fire('ready-to-show')
    created[0].calls.length = 0
    notifications[0].onClick()
    expect(created[0].calls).toContain('focus')
    expect(prompter.focus(EXT_A)).toBe(true)
    prompter.close(EXT_A)
    expect(prompter.focus(EXT_A)).toBe(false)
  })

  it('the flash stops once the window has focus', () => {
    const { prompter, created } = setup(null)
    void prompter.open(EXT_A, { expiresAt: Date.now() + 60_000, onShown: () => {} })
    created[0].fire('focus')
    expect(created[0].calls).toContain('flash:false')
  })

  it('the origin is escaped in the page', () => {
    const { prompter, created } = setup(null)
    void prompter.open('chrome-extension://<b>x</b>', { expiresAt: Date.now() + 60_000, onShown: () => {} })
    const html = decodeURIComponent(created[0].url)
    expect(html).not.toContain('<b>x</b>')
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;')
  })
})

describe('approved extensions window', () => {
  it('lists approved extensions, revokes one, goes through the foreground routine, single instance', () => {
    const { deps, created } = setup(null)
    let list = [
      { origin: EXT_A, source: 'approved' as const },
      { origin: 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba', source: 'configured' as const },
    ]
    const revoke = vi.fn((o: string) => {
      list = list.filter((i) => i.origin !== o)
    })
    const settings = createApprovedExtensionsWindow(deps, { list: () => list, revoke })
    settings.show()
    created[0].fire('ready-to-show')
    expect(created[0].calls).toEqual(FRONT)
    const html = decodeURIComponent(created[0].url)
    expect(html).toContain(EXT_A)
    expect(html).toContain('set by WRDESK_LOCAL_API_ALLOWED_ORIGINS')
    const nonce = /name="n" value="([0-9a-f]+)"/.exec(html)?.[1]
    created[0].navigate(`https://wrdesk-approval.invalid/revoke?n=${nonce}&origin=${encodeURIComponent(EXT_A)}`)
    expect(revoke).toHaveBeenCalledWith(EXT_A)
    expect(decodeURIComponent(created[0].url)).not.toContain(`value="${EXT_A}"`)
    settings.show()
    expect(created).toHaveLength(1)
  })
})

describe('guard: every approval window goes through the foreground routine', () => {
  const dir = path.resolve(__dirname, '..')
  const prompt = fs.readFileSync(path.join(dir, 'approvalPrompt.ts'), 'utf8')
  const main = fs.readFileSync(path.resolve(dir, '..', '..', 'main.ts'), 'utf8')

  it('approvalPrompt.ts creates windows in exactly one place, which runs bringWindowToFront', () => {
    expect(prompt.match(/deps\.createWindow\(/g)).toHaveLength(1)
    expect(prompt).not.toMatch(/new BrowserWindow\(/)
    expect(prompt).not.toMatch(/showMessageBox/)
    const fn = prompt.slice(prompt.indexOf('function openForegroundWindow('), prompt.indexOf('export function createApprovalPrompter('))
    expect(fn).toContain('deps.createWindow(')
    expect(fn).toContain('bringWindowToFront(w, { alwaysOnTop: true })')
  })

  it('bringWindowToFront restores, shows, raises, focuses and flashes', () => {
    const w = fakeWindow({}, { minimized: true })
    bringWindowToFront(w, { alwaysOnTop: true })
    expect(w.calls).toEqual(['restore', 'show', 'alwaysOnTop:true', 'moveTop', 'show', 'focus', 'flash:true'])
  })

  it('main.ts builds the pairing with createApprovalPrompter and no native message box', () => {
    const start = main.indexOf('const localApiPairing = new LocalApiPairing({')
    const block = main.slice(start, main.indexOf('const wss = new WebSocketServer({', start))
    expect(start).toBeGreaterThan(0)
    expect(block).toContain('prompter: createApprovalPrompter(approvalWindowDeps)')
    expect(block).not.toMatch(/showMessageBox|prompt:/)
  })
})

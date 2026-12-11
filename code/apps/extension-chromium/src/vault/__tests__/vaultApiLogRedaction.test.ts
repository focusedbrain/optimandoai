/**
 * The vault API client logs every request and response; no password, recovery key, session token
 * or item value may reach a log line. Uses made-up marker strings, never real secrets.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const SECRETS = {
  password: 'MARKER-pw-7f3a',
  currentPassword: 'MARKER-cur-91bb',
  newPassword: 'MARKER-new-22cd',
  recoveryKey: 'MARKER-rk-ABCD-EFGH',
  sessionToken: 'MARKER-vsbt-55ee',
}

describe('vault api log redaction', () => {
  let logLines: string[]

  beforeEach(() => {
    vi.resetModules()
    logLines = []
    const record = (...args: unknown[]) => logLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    vi.spyOn(console, 'log').mockImplementation(record)
    vi.spyOn(console, 'warn').mockImplementation(record)
    vi.spyOn(console, 'error').mockImplementation(record)
    ;(globalThis as any).window = { vaultDebugLogs: [], addEventListener: () => undefined, dispatchEvent: () => true }
    ;(globalThis as any).chrome = {
      runtime: {
        lastError: undefined,
        onMessage: { addListener: () => undefined },
        sendMessage: (msg: any, cb: (r: any) => void) => {
          // Echo a success response that itself carries secrets.
          cb({ success: true, data: { recoveryKey: SECRETS.recoveryKey, kind: 'standard' }, sessionToken: SECRETS.sessionToken, body: msg?.body })
        },
      },
      storage: { local: { get: (_k: any, cb: any) => cb?.({}), set: () => Promise.resolve(), remove: () => Promise.resolve() } },
    }
  })

  it('redactForLog replaces every secret field at any depth', async () => {
    const { redactForLog } = await import('../api')
    const out = JSON.stringify(redactForLog({ a: { ...SECRETS }, list: [{ recoveryKey: SECRETS.recoveryKey }], endpoint: '/kind' }))
    for (const v of Object.values(SECRETS)) expect(out).not.toContain(v)
    expect(out).toContain('/kind')
  })

  it('no secret reaches a log line or the debug log during vault calls', async () => {
    const api = await import('../api')
    await api.unlockVault(SECRETS.password, 'v1').catch(() => undefined)
    await api.changeVaultKind('standard', { currentPassword: SECRETS.currentPassword }).catch(() => undefined)
    await api.changeVaultKind('extra_protected', { newPassword: SECRETS.newPassword }).catch(() => undefined)
    await api.unlockWithRecoveryKey(SECRETS.recoveryKey, 'v1').catch(() => undefined)
    const key = await api.createRecoveryKey().catch(() => undefined)
    expect(key).toBe(SECRETS.recoveryKey) // positive control: the call returned the secret to the caller

    const all = logLines.join('\n') + '\n' + JSON.stringify((globalThis as any).window.vaultDebugLogs)
    expect(logLines.length).toBeGreaterThan(0)
    for (const v of Object.values(SECRETS)) expect(all).not.toContain(v)
  })
})

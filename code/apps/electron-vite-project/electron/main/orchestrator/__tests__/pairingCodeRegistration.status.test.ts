/**
 * Item D — the pairing code's registration with the coordination service is a
 * visible state (registered / pending / failed + reason), exposed through
 * getDeviceInfo and shown next to the code. No outcome ends only in a console line.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-reg-'))
vi.mock('electron', () => ({
  app: { getPath: () => userData },
  ipcMain: { handle: () => undefined },
  BrowserWindow: { getAllWindows: () => [] },
}))

import {
  ensurePairingCodeRegistered,
  getPairingCode,
  getPairingCodeRegistrationStatus,
  regeneratePairingCode,
  setPairingCodeRegistrar,
  _resetPairingCodeRegistrationForTests,
  type PairingCodeRegistrarResult,
} from '../orchestratorModeStore'
import { pairingCodeRegistrationView } from '../../../../../../packages/shared/src/handshake/pairingCodeRegistration'

describe('pairing-code registration status', () => {
  beforeEach(() => {
    _resetPairingCodeRegistrationForTests()
    setPairingCodeRegistrar(null)
  })
  afterEach(() => setPairingCodeRegistrar(null))

  test('no registrar yet → pending, says the device is not connected yet', () => {
    const s = getPairingCodeRegistrationStatus()
    expect(s.state).toBe('pending')
    expect(s.code).toBe(getPairingCode())
    expect(s.reason).toContain('not connected to the coordination service yet')
  })

  test('inserted → registered for the current code; view says usable', async () => {
    setPairingCodeRegistrar(async () => 'inserted')
    const code = await ensurePairingCodeRegistered()
    const s = getPairingCodeRegistrationStatus()
    expect(s).toMatchObject({ state: 'registered', code })
    const view = pairingCodeRegistrationView(code, s)
    expect(view.usable).toBe(true)
    expect(view.text).toContain('Registered')
  })

  test('unavailable (retryable) → pending with the reason; view says it cannot be used yet', async () => {
    setPairingCodeRegistrar(async () => ({ result: 'unavailable', reason: 'this device is not signed in to the coordination service' }))
    const code = await ensurePairingCodeRegistered()
    const s = getPairingCodeRegistrationStatus()
    expect(s).toMatchObject({ state: 'pending', code, reason: 'this device is not signed in to the coordination service' })
    const view = pairingCodeRegistrationView(code, s)
    expect(view.usable).toBe(false)
    expect(view.text).toContain('cannot be used yet')
    expect(view.text).toContain('not signed in')
  })

  test('definite refusal → failed with the reason', async () => {
    setPairingCodeRegistrar(async () => ({ result: 'unavailable', reason: 'the coordination service refused the code (HTTP 400)', retryable: false }))
    await ensurePairingCodeRegistered()
    const s = getPairingCodeRegistrationStatus()
    expect(s.state).toBe('failed')
    expect(pairingCodeRegistrationView(s.code, s)).toMatchObject({ usable: false, kind: 'error' })
  })

  test('registrar throws → failed with the error', async () => {
    setPairingCodeRegistrar(async () => {
      throw new Error('boom')
    })
    await ensurePairingCodeRegistered()
    const s = getPairingCodeRegistrationStatus()
    expect(s.state).toBe('failed')
    expect(s.reason).toContain('boom')
  })

  test('every attempt collides → failed (no silent "persisting locally" end state), code replaced each time', async () => {
    const seen: string[] = []
    const before = getPairingCode()
    setPairingCodeRegistrar(async (c): Promise<PairingCodeRegistrarResult> => {
      seen.push(c)
      return 'collision'
    })
    const code = await ensurePairingCodeRegistered()
    expect(seen).toHaveLength(5)
    expect(seen[0]).toBe(before)
    expect(getPairingCode()).toBe(code)
    expect(code).not.toBe(before)
    const s = getPairingCodeRegistrationStatus()
    expect(s).toMatchObject({ state: 'failed', code })
    expect(s.reason).toContain('Regenerate')
  })

  test('collision then insert → registered for the new code', async () => {
    let n = 0
    setPairingCodeRegistrar(async () => (n++ === 0 ? 'collision' : 'inserted'))
    const before = getPairingCode()
    const code = await ensurePairingCodeRegistered()
    expect(code).not.toBe(before)
    expect(getPairingCodeRegistrationStatus()).toMatchObject({ state: 'registered', code })
  })

  test('a status for an older code reads as pending after Regenerate until confirmed', async () => {
    setPairingCodeRegistrar(async () => 'inserted')
    const first = await ensurePairingCodeRegistered()
    expect(getPairingCodeRegistrationStatus().state).toBe('registered')
    let release!: () => void
    setPairingCodeRegistrar(
      () =>
        new Promise((resolve) => {
          release = () => resolve('inserted')
        }),
    )
    const pending = regeneratePairingCode()
    await Promise.resolve()
    const mid = getPairingCodeRegistrationStatus()
    expect(mid.code).not.toBe(first)
    expect(mid.state).toBe('pending')
    release()
    const second = await pending
    expect(getPairingCodeRegistrationStatus()).toMatchObject({ state: 'registered', code: second })
  })
})

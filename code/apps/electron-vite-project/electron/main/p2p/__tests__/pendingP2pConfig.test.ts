/**
 * Relay settings left by the session tooling are applied once when the ledger opens, then the
 * file is gone — also when the file is invalid.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const upserts: any[] = []
vi.mock('../p2pConfig', () => ({
  upsertP2PConfig: (_db: unknown, partial: unknown) => {
    upserts.push(partial)
  },
}))

import { PENDING_P2P_CONFIG_FILE, applyPendingP2pConfig } from '../pendingP2pConfig'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wr-pending-p2p-'))
  upserts.length = 0
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const file = () => join(dir, PENDING_P2P_CONFIG_FILE)

describe('applyPendingP2pConfig', () => {
  it('does nothing without a pending file', () => {
    expect(applyPendingP2pConfig({}, dir, () => {})).toBe(false)
    expect(upserts).toHaveLength(0)
  })

  it('applies valid relay URLs once and deletes the file', () => {
    writeFileSync(
      file(),
      JSON.stringify({ coordination_url: 'http://10.0.0.5:51249', coordination_ws_url: 'ws://10.0.0.5:51249/beap/ws' }),
    )
    expect(applyPendingP2pConfig({}, dir, () => {})).toBe(true)
    expect(existsSync(file())).toBe(false)
    expect(upserts).toEqual([
      expect.objectContaining({
        relay_mode: 'local',
        coordination_url: 'http://10.0.0.5:51249',
        coordination_ws_url: 'ws://10.0.0.5:51249/beap/ws',
        coordination_enabled: true,
      }),
    ])
    expect(applyPendingP2pConfig({}, dir, () => {})).toBe(false)
    expect(upserts).toHaveLength(1)
  })

  it('ignores and deletes a file with wrong schemes or bad JSON', () => {
    writeFileSync(file(), JSON.stringify({ coordination_url: 'file:///etc/passwd', coordination_ws_url: 'ws://x' }))
    expect(applyPendingP2pConfig({}, dir, () => {})).toBe(false)
    expect(existsSync(file())).toBe(false)
    writeFileSync(file(), '{not json')
    expect(applyPendingP2pConfig({}, dir, () => {})).toBe(false)
    expect(existsSync(file())).toBe(false)
    expect(upserts).toHaveLength(0)
  })
})

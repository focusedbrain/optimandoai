/**
 * @vitest-environment jsdom
 *
 * Defect 3 (build019 sandbox log): the sidebar WR Chat kept a stored Host AI selection whose
 * handshake (hs-e8a385c7) was no longer active → `[HOST_AI_CHAT_BLOCKED] … ledger_assert_NO_ACTIVE_INTERNAL_HOST_HANDSHAKE`
 * and "No host is paired for this account". A stored selection is now checked against the
 * handshakes listed as active before use: re-bound to the active handshake of the same Host
 * device, or cleared with the real reason.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  checkStoredHostSelection,
  adoptPersistedWrChatSelection,
  keepHostSelectionWhileLedgerLocked,
  noteWrChatSelectorRowsForSelectionCheck,
  peekStaleHostSelectionReason,
  reconcileWrChatSelectionWithRows,
  resetWrChatStoredHostSelectionForTests,
  validateStoredHostSelection,
} from '../lib/wrChatStoredHostSelection'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  loadPersistedWrChatExtensionModel,
  persistWrChatExtensionModelId,
} from '../lib/wrChatExtensionModelPersistence'
import { buildWrChatSelectorModelsFromLlmStatus } from '../lib/wrChatModelsFromLlmStatus'

const OLD_HID = 'hs-e8a385c7-0000-4000-8000-000000000001'
const NEW_HID = 'hs-b9c6b196-031c-43c8-b6d0-0a86a282a1cd'
const HOST_DEVICE = '8929353a-5cbc-46f7-b4d9-6439b82a14ca'
const OTHER_DEVICE = '11111111-2222-4333-8444-555555555555'

const hostId = (hid: string, model: string) =>
  `host-internal:${encodeURIComponent(hid)}:${encodeURIComponent(model)}`

const STALE = hostId(OLD_HID, 'gemma-4-12B')
const NEW_ACTIVE = hostId(NEW_HID, 'gemma-4-12B')
const NEW_OTHER_MODEL = hostId(NEW_HID, 'qwen-3-8B')

const activeRows = [
  { name: NEW_OTHER_MODEL, hostAi: true, isHostActiveModel: false, hostDeviceId: HOST_DEVICE },
  { name: NEW_ACTIVE, hostAi: true, isHostActiveModel: true, hostDeviceId: HOST_DEVICE },
  { name: 'llama3.1:8b' },
]

describe('checkStoredHostSelection', () => {
  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => {}))
  afterEach(() => {
    vi.restoreAllMocks()
    resetWrChatStoredHostSelectionForTests()
    localStorage.clear()
  })

  it('keeps a selection whose handshake is listed as active', () => {
    expect(checkStoredHostSelection({ surface: 't', storedId: NEW_ACTIVE, rows: activeRows })).toEqual({ action: 'keep' })
  })

  it('keeps non-Host selections untouched', () => {
    expect(checkStoredHostSelection({ surface: 't', storedId: 'llama3.1:8b', rows: [] })).toEqual({ action: 'keep' })
  })

  it('switches a stale handshake to the active handshake of the same Host device, same model first', () => {
    const r = checkStoredHostSelection({ surface: 't', storedId: STALE, rows: activeRows, storedHostDeviceId: HOST_DEVICE })
    expect(r).toMatchObject({ action: 'switch', modelId: NEW_ACTIVE, toHandshakeId: NEW_HID, fromHandshakeId: OLD_HID })
  })

  it('does not switch to a different Host device', () => {
    const rows = activeRows.map((r) => (r.hostDeviceId ? { ...r, hostDeviceId: OTHER_DEVICE } : r))
    const r = checkStoredHostSelection({ surface: 't', storedId: STALE, rows, storedHostDeviceId: HOST_DEVICE })
    expect(r.action).toBe('clear')
  })

  it('clears with the real reason when the Host device of the selection is unknown', () => {
    const r = checkStoredHostSelection({ surface: 't', storedId: STALE, rows: activeRows })
    expect(r.action).toBe('clear')
    if (r.action !== 'clear') return
    expect(r.message).toContain('hs-e8a385c7')
    expect(r.message).toContain('no longer active')
    expect(r.message).not.toMatch(/No Host is paired/i)
  })

  it('clears with "no active internal handshake" when no Host row is listed at all', () => {
    const r = checkStoredHostSelection({ surface: 't', storedId: STALE, rows: [{ name: 'llama3.1:8b' }], storedHostDeviceId: HOST_DEVICE })
    expect(r.action).toBe('clear')
    if (r.action !== 'clear') return
    expect(r.message).toMatch(/no active internal handshake with a Host/)
  })
})

describe('validateStoredHostSelection (shared by the sidebar paths and the mode override)', () => {
  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => {}))
  afterEach(() => {
    vi.restoreAllMocks()
    resetWrChatStoredHostSelectionForTests()
    localStorage.clear()
  })

  it('keeps every id while no list has been loaded yet', () => {
    expect(validateStoredHostSelection('t', STALE)).toEqual({ modelId: STALE })
  })

  it('an empty loaded list clears a stale Host id and keeps the reason', () => {
    noteWrChatSelectorRowsForSelectionCheck([])
    expect(validateStoredHostSelection('t', STALE)).toBeNull()
    expect(peekStaleHostSelectionReason()).toMatch(/no longer active/)
  })

  it('re-binds through the Host device persisted with the selection', () => {
    persistWrChatExtensionModelId(STALE, 'user', HOST_DEVICE)
    const persisted = loadPersistedWrChatExtensionModel()
    expect(persisted).toMatchObject({ modelId: STALE, selectionSource: 'user', hostDeviceId: HOST_DEVICE })
    noteWrChatSelectorRowsForSelectionCheck(activeRows)
    expect(validateStoredHostSelection('t', persisted!.modelId, persisted!.hostDeviceId)).toEqual({
      modelId: NEW_ACTIVE,
      hostDeviceId: HOST_DEVICE,
    })
    expect(peekStaleHostSelectionReason()).toBeNull()
  })

  it('selector rows from llm.status carry the Host device id', () => {
    const rows = buildWrChatSelectorModelsFromLlmStatus({
      wrChatAvailableModels: [
        { id: NEW_ACTIVE, displayName: 'Host AI · gemma', kind: 'host_internal', hostDeviceId: HOST_DEVICE },
        { id: 'llama3.1:8b', displayName: 'llama', kind: 'local_ollama' },
      ],
    })
    expect(rows[0]!.hostDeviceId).toBe(HOST_DEVICE)
    expect(rows[1]!.hostDeviceId).toBeUndefined()
  })
})

describe('getEffectiveLlmModelNameForActiveMode — custom mode override', () => {
  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => {}))
  afterEach(() => {
    vi.restoreAllMocks()
    resetWrChatStoredHostSelectionForTests()
    vi.resetModules()
  })

  async function loadWithOverride(modelName: string) {
    vi.resetModules()
    vi.doMock('../shared/ui/customModeTypes', async (orig) => ({
      ...(await orig<typeof import('../shared/ui/customModeTypes')>()),
      isPersistedModeId: () => true,
    }))
    vi.doMock('../stores/useUIStore', () => ({ useUIStore: { getState: () => ({ mode: 'mode-1' }) } }))
    vi.doMock('../stores/useCustomModesStore', () => ({
      useCustomModesStore: { getState: () => ({ getById: () => ({ id: 'mode-1' }) }) },
    }))
    vi.doMock('../shared/ui/customModeRuntime', () => ({
      customModeDefinitionToRuntime: () => ({ modelName }),
    }))
    const sel = await import('../lib/wrChatStoredHostSelection')
    const rt = await import('../stores/activeCustomModeRuntime')
    return { sel, rt }
  }

  it('a stale Host override falls back to the WR Chat selection and keeps the reason', async () => {
    const { sel, rt } = await loadWithOverride(STALE)
    sel.noteWrChatSelectorRowsForSelectionCheck(activeRows)
    expect(rt.getEffectiveLlmModelNameForActiveMode(NEW_ACTIVE, '')).toBe(NEW_ACTIVE)
    expect(sel.peekStaleHostSelectionReason()).toMatch(/no longer active/)
  })

  it('a valid Host override is still used', async () => {
    const { sel, rt } = await loadWithOverride(NEW_OTHER_MODEL)
    sel.noteWrChatSelectorRowsForSelectionCheck(activeRows)
    expect(rt.getEffectiveLlmModelNameForActiveMode('llama3.1:8b', '')).toBe(NEW_OTHER_MODEL)
  })
})

describe('one reconcile step for every extension WR Chat surface (side panel and popup)', () => {
  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => {}))
  afterEach(() => {
    vi.restoreAllMocks()
    resetWrChatStoredHostSelectionForTests()
    localStorage.clear()
  })

  it('re-binds a stale persisted Host selection to the same Host and persists the switch', () => {
    persistWrChatExtensionModelId(STALE, 'user', HOST_DEVICE)
    expect(reconcileWrChatSelectionWithRows('popup_wrchat', activeRows, '')).toEqual({ action: 'switch', modelId: NEW_ACTIVE })
    expect(loadPersistedWrChatExtensionModel()).toMatchObject({ modelId: NEW_ACTIVE, selectionSource: 'user', hostDeviceId: HOST_DEVICE })
  })

  it('clears a stale selection with no Host row left and returns the real reason, not "no host paired"', () => {
    persistWrChatExtensionModelId(STALE, 'user', OTHER_DEVICE)
    const r = reconcileWrChatSelectionWithRows('popup_wrchat', [{ name: 'llama3.1:8b' }], STALE)
    expect(r.action).toBe('clear')
    expect(r.action === 'clear' && r.reason).toMatch(/no longer active/)
    expect(loadPersistedWrChatExtensionModel()).toBeNull()
  })

  it('keeps a valid selection unchanged', () => {
    persistWrChatExtensionModelId(NEW_ACTIVE, 'user', HOST_DEVICE)
    expect(reconcileWrChatSelectionWithRows('popup_wrchat', activeRows, NEW_ACTIVE)).toEqual({ action: 'keep' })
  })

  it('a selection persisted by another surface is checked before it is adopted', () => {
    noteWrChatSelectorRowsForSelectionCheck([{ name: 'llama3.1:8b' }])
    persistWrChatExtensionModelId(STALE, 'user')
    const r = adoptPersistedWrChatSelection('popup_wrchat_sync')
    expect(r?.action).toBe('clear')
    expect(loadPersistedWrChatExtensionModel()).toBeNull()
  })

  it('while the handshake ledger is locked a Host selection is kept, not cleared as "no Host"', () => {
    persistWrChatExtensionModelId(STALE, 'user', HOST_DEVICE)
    const status = { hostLedgerLocked: true, wrChatAvailableModels: [{ id: 'llama3.1:8b', displayName: 'llama', kind: 'local_ollama' }] }
    expect(reconcileWrChatSelectionWithRows('popup_wrchat', [{ name: 'llama3.1:8b' }], STALE, { hostLedgerLocked: true })).toEqual({ action: 'keep' })
    expect(loadPersistedWrChatExtensionModel()?.modelId).toBe(STALE)
    expect(keepHostSelectionWhileLedgerLocked(status, STALE)).toBe(true)
    expect(keepHostSelectionWhileLedgerLocked(status, 'llama3.1:8b')).toBe(false)
    expect(keepHostSelectionWhileLedgerLocked({}, STALE)).toBe(false)
  })

  it('the side panel and the popup both use the shared reconcile step', () => {
    const src = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8')
    for (const f of ['sidepanel.tsx', 'popup-chat.tsx']) {
      expect(src(f)).toContain('reconcileWrChatSelectionWithRows(')
      expect(src(f)).toContain('adoptPersistedWrChatSelection(')
    }
  })
})

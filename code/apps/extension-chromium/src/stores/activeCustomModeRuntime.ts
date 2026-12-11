/**
 * Resolves the active custom mode (if any) from UI mode id + persisted custom modes.
 */

import { useMemo } from 'react'
import { useUIStore } from './useUIStore'
import { useCustomModesStore } from './useCustomModesStore'
import { isPersistedModeId } from '../shared/ui/customModeTypes'
import {
  customModeDefinitionToRuntime,
  type CustomModeRuntimeConfig,
} from '../shared/ui/customModeRuntime'
import { validateStoredHostSelection } from '../lib/wrChatStoredHostSelection'

export type { CustomModeRuntimeConfig } from '../shared/ui/customModeRuntime'

export function getActiveCustomModeRuntime(): CustomModeRuntimeConfig | null {
  const mode = useUIStore.getState().mode
  if (!isPersistedModeId(mode)) return null
  const def = useCustomModesStore.getState().getById(mode)
  if (!def) return null
  return customModeDefinitionToRuntime(def)
}

export function useActiveCustomModeRuntime(): CustomModeRuntimeConfig | null {
  const mode = useUIStore((s) => s.mode)
  const modes = useCustomModesStore((s) => s.modes)
  return useMemo(() => {
    if (!isPersistedModeId(mode)) return null
    const def = modes.find((m) => m.id === mode)
    if (!def) return null
    return customModeDefinitionToRuntime(def)
  }, [mode, modes])
}

/**
 * Resolves the LLM model id for the active custom automation.
 * If the automation has a non-empty `modelName`, that overrides WR Chat’s picker.
 * If `modelName` is empty, returns the current WR Chat selection (`fallbackRef` / `fallbackState`).
 * A Host AI override whose handshake is no longer active is not used: it is re-bound to the active
 * handshake of the same Host when one is listed, otherwise WR Chat's own selection applies and the
 * reason is kept (`peekStaleHostSelectionReason`).
 */
export function getEffectiveLlmModelNameForActiveMode(
  fallbackRef: string,
  fallbackState: string,
): string {
  const rt = getActiveCustomModeRuntime()
  const override = rt?.modelName?.trim()
  if (override) {
    const checked = validateStoredHostSelection('active_mode_override', override)
    if (checked) return checked.modelId
  }
  return (fallbackRef || fallbackState || '').trim()
}

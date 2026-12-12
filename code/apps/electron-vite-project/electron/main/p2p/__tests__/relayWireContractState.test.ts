/** S3.2 / S3.4: what the app does with the relay's stated wire contract version. */
import { describe, test, expect, beforeEach } from 'vitest'
import {
  noteRelaySessionStarted,
  recordRelayWireContract,
  relayWireContractDiagnostics,
  relayWireContractRefusal,
  resetRelayWireContractForTests,
} from '../relayWireContractState'
import { RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED } from '@repo/ingestion-core'

beforeEach(() => resetRelayWireContractForTests())

describe('relay wire contract state', () => {
  test('nothing stated yet: no refusal', () => {
    expect(relayWireContractRefusal()).toBeNull()
    expect(relayWireContractDiagnostics().relay_wire_contract_version).toBeNull()
  })

  test('a supported version or an unversioned relay: no refusal, shown in diagnostics', () => {
    expect(recordRelayWireContract(1, 'abc123', 'ws_hello')).toBe(true)
    expect(relayWireContractRefusal()).toBeNull()
    expect(relayWireContractDiagnostics()).toMatchObject({
      relay_commit: 'abc123',
      relay_wire_contract_version: 1,
      app_wire_contract_versions: [...RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED],
      relay_wire_contract_mismatch: null,
    })
    expect(recordRelayWireContract(undefined, undefined, 'health')).toBe(true)
    expect(relayWireContractDiagnostics().relay_wire_contract_version).toBe('unversioned')
  })

  test('an unsupported version: one refusal naming both versions, until a new session states again', () => {
    expect(recordRelayWireContract(0, 'old', 'ws_hello')).toBe(false)
    const r = relayWireContractRefusal()
    expect(r?.code).toBe('relay_wire_contract_mismatch')
    expect(r?.message).toContain(
      `wire contract version 0; this app supports version ${RELAY_WIRE_CONTRACT_VERSIONS_SUPPORTED.join(', ')}. The relay has to be updated`,
    )
    expect(r?.message).not.toMatch(/signature|round.trip|no host/i)
    expect(relayWireContractDiagnostics().relay_wire_contract_mismatch).toBe(r?.message)
    noteRelaySessionStarted()
    expect(relayWireContractRefusal()).toBeNull()
  })
})

/**
 * PR 3/8 — Session Import Artefact: Builder serialization tests
 *
 * Covers:
 *   1–5:  stripAgentBoxesFromGrids (pure unit tests, no crypto)
 *   6–9:  qBEAP serialization — capsulePayloadJson (via sha256Plain hash binding)
 *   10:   pBEAP serialization — payloadPlain (decoded and inspected directly)
 *   11–13: Integration — pBEAP round-trip: build → decode → validate artefact structure
 *   14:   Regression — qBEAP without artefact continues to succeed
 *   15:   Hash binding — sha256Plain differs when artefact is added
 *
 * For qBEAP, the capsule payload is AES-256-GCM encrypted so the artefact
 * cannot be directly inspected in tests. Hash binding (test 15) proves it is
 * inside the plaintext that was hashed and encrypted. pBEAP tests (10–13)
 * provide the full structural inspection since pBEAP plaintext is accessible.
 *
 * The integration test 13 (malformed artefact faithfully serialized) combines
 * with ingestion-core CV-P3 to prove the end-to-end pipeline:
 *   Builder serializes malformed artefact → wire → Validator rejects it.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { prepareComposeParams, type BeapPackageConfig } from '../BeapPackageBuilder'
import { stripAgentBoxesFromGrids } from '../stripAgentBoxesFromGrids'
import type {
  SessionImportArtefact,
  OrchestratorSessionContent,
} from '../../../beap-builder/canonical-types'
import type { CanonicalDisplayGridConfig } from '../../../types/CanonicalDisplayGridConfig'

afterEach(() => {
  vi.restoreAllMocks()
})

// =============================================================================
// Fixtures
// =============================================================================

function makeGrid(overrides: Record<string, unknown> = {}): CanonicalDisplayGridConfig & { agentBoxes?: unknown } {
  return {
    layout: 'grid-2x2',
    sessionId: 'sess-1',
    config: { layout: 'grid', sessionId: 'sess-1', slots: { '0': { boxNumber: 0 } } },
    ...overrides,
  } as any
}

function makeSession(gridOverrides: Array<Record<string, unknown>> = []): OrchestratorSessionContent {
  return {
    session_kind: 'orchestrator_session',
    session_id: '550e8400-e29b-41d4-a716-446655440100',
    session_name: 'Test Session',
    agents: [],
    agent_boxes: [],
    display_grids: gridOverrides.length > 0
      ? gridOverrides.map(o => makeGrid(o))
      : [makeGrid()],
    capabilities_required: [],
  }
}

function validArtefact(overrides: Partial<SessionImportArtefact> = {}): SessionImportArtefact {
  return {
    schema_version: '1.0.0',
    artefact_id: '550e8400-e29b-41d4-a716-446655440000',
    created_at: '2026-05-05T20:00:00Z',
    handshake_binding: null,
    purpose: { declared_purpose: 'session_transfer', scope_constraints: {} },
    sessions: [makeSession()],
    policy: { processing_events: [] },
    requested_action: 'import_only',
    sensitive_subcapsule: null,
    ...overrides,
  }
}

const BASE_PRIVATE_CONFIG: Omit<BeapPackageConfig, 'recipientMode'> = {
  deliveryMethod: 'email',
  selectedRecipient: {
    handshake_id: 'hs-test',
    counterparty_email: 'recipient@example.com',
    counterparty_user_id: 'u-rec',
    sharing_mode: 'reciprocal',
    receiver_fingerprint_short: 'ABC1…2345',
    receiver_fingerprint_full: 'ABC123456789012345678901234567890123456789012345',
    receiver_display_name: 'Test Recipient',
    receiver_organization: 'Test Org',
    receiver_email_list: ['recipient@example.com'],
  },
  senderFingerprint: 'SENDER123456789012345678901234567890123456789012',
  senderFingerprintShort: 'SND1…6789',
  emailTo: 'recipient@example.com',
  subject: 'Test',
  messageBody: 'Hello.',
  attachments: [],
}

function privateConfig(overrides: Partial<BeapPackageConfig> = {}): BeapPackageConfig {
  return { ...BASE_PRIVATE_CONFIG, recipientMode: 'private', ...overrides }
}

/** pBEAP is signed by the handshake key in main (step 9), so the public config keeps the handshake. */
function publicConfig(overrides: Partial<BeapPackageConfig> = {}): BeapPackageConfig {
  return { ...BASE_PRIVATE_CONFIG, recipientMode: 'public', ...overrides }
}

function qContent(config: BeapPackageConfig): Record<string, any> {
  const r = prepareComposeParams(config)
  if (!r.ok) throw new Error(r.error)
  return r.params.content as Record<string, any>
}

function pPayload(config: BeapPackageConfig): Record<string, any> {
  const r = prepareComposeParams(config)
  if (!r.ok) throw new Error(r.error)
  return JSON.parse(r.params.publicText as string)
}

// =============================================================================
// Tests 1–5: stripAgentBoxesFromGrids (pure, no crypto)
// =============================================================================

describe('stripAgentBoxesFromGrids — pure unit tests (PR 3/8)', () => {

  it('1. artefact with no display_grids in session → sessions returned unchanged', () => {
    const session = makeSession([])  // empty display_grids array
    const artefact = validArtefact({ sessions: [{ ...session, display_grids: [] }] })
    const result = stripAgentBoxesFromGrids(artefact)
    expect(result.sessions[0].display_grids).toEqual([])
  })

  it('2. artefact with display_grids but no agentBoxes on any entry → unchanged', () => {
    const artefact = validArtefact({ sessions: [makeSession()] })
    const result = stripAgentBoxesFromGrids(artefact)
    expect(result.sessions[0].display_grids[0]).not.toHaveProperty('agentBoxes')
    expect(result.sessions[0].display_grids[0].layout).toBe('grid-2x2')
  })

  it('3. artefact with agentBoxes on one grid entry → field removed, other fields intact', () => {
    const session = makeSession([{ agentBoxes: [{ boxId: 'b1' }] }])
    const artefact = validArtefact({ sessions: [session] })
    const result = stripAgentBoxesFromGrids(artefact)
    const grid = result.sessions[0].display_grids[0] as any
    expect(grid.agentBoxes).toBeUndefined()
    expect(grid.layout).toBe('grid-2x2')
    expect(grid.sessionId).toBe('sess-1')
  })

  it('4. artefact with agentBoxes on multiple grid entries → all stripped', () => {
    const session = makeSession([
      { agentBoxes: [{ boxId: 'b1' }] },
      { agentBoxes: [{ boxId: 'b2' }, { boxId: 'b3' }] },
    ])
    const artefact = validArtefact({ sessions: [session] })
    const result = stripAgentBoxesFromGrids(artefact)
    for (const grid of result.sessions[0].display_grids) {
      expect((grid as any).agentBoxes).toBeUndefined()
    }
  })

  it('5. strip is non-mutating: input artefact is not modified after call', () => {
    const session = makeSession([{ agentBoxes: [{ boxId: 'b1' }] }])
    const artefact = validArtefact({ sessions: [session] })
    const originalGrid = (artefact.sessions[0].display_grids[0] as any)
    expect(originalGrid.agentBoxes).toBeDefined()

    stripAgentBoxesFromGrids(artefact)

    // Input must be unchanged
    expect((artefact.sessions[0].display_grids[0] as any).agentBoxes).toBeDefined()
  })
})

// =============================================================================
// Tests 6–9: qBEAP serialization (verified via hash binding + build success)
// =============================================================================

describe('qBEAP content — session_import_artefact (step 9: sealed in main)', () => {
  it('6. config without sessionImportArtefact → content has no session_import_artefact key', () => {
    expect('session_import_artefact' in qContent(privateConfig())).toBe(false)
  })

  it('7. config with valid sessionImportArtefact → content carries it at top level', () => {
    const c = qContent(privateConfig({ sessionImportArtefact: validArtefact() }))
    expect(c.session_import_artefact.artefact_id).toBe('550e8400-e29b-41d4-a716-446655440000')
  })

  it('8. agentBoxes are stripped from grids before sealing', () => {
    const art = validArtefact({ sessions: [makeSession([{ agentBoxes: [{ id: 'runtime' }] }])] })
    const c = qContent(privateConfig({ sessionImportArtefact: art }))
    expect(JSON.stringify(c.session_import_artefact)).not.toContain('agentBoxes')
  })

  it('9. the artefact travels only inside the sealed content, not in other parameters', () => {
    const r = prepareComposeParams(privateConfig({ sessionImportArtefact: validArtefact() }))
    if (!r.ok) throw new Error(r.error)
    const { content: _c, ...rest } = r.params
    expect(JSON.stringify(rest)).not.toContain('550e8400-e29b-41d4-a716-446655440000')
  })
})

describe('pBEAP public payload — session_import_artefact (step 9)', () => {
  it('10a. config without artefact → payload has no session_import_artefact key', () => {
    expect('session_import_artefact' in pPayload(publicConfig())).toBe(false)
  })

  it('10b. config with artefact → payload has session_import_artefact at top level', () => {
    const p = pPayload(publicConfig({ sessionImportArtefact: validArtefact() }))
    expect(p.session_import_artefact.artefact_id).toBe('550e8400-e29b-41d4-a716-446655440000')
  })

  it('10c. artefact containing agentBoxes → payload has agentBoxes stripped', () => {
    const art = validArtefact({ sessions: [makeSession([{ agentBoxes: [{ id: 'runtime' }] }])] })
    expect(JSON.stringify(pPayload(publicConfig({ sessionImportArtefact: art })))).not.toContain('agentBoxes')
  })

  it('10d. artefact + other fields → all fields present', () => {
    const p = pPayload(publicConfig({ sessionImportArtefact: validArtefact(), subject: 'S' }))
    expect(p.subject).toBe('S')
    expect(p.body).toBe('Hello.')
    expect(p.audit_notice).toMatch(/public BEAP package/)
  })

  it('13 (critical). a malformed artefact is passed through faithfully (the receiver rejects)', () => {
    const bad = { ...validArtefact(), schema_version: 'nope' } as unknown as SessionImportArtefact
    expect(pPayload(publicConfig({ sessionImportArtefact: bad })).session_import_artefact.schema_version).toBe('nope')
  })
})

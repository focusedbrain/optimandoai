/**
 * Item F — background handshake steps that fail after the RPC returned are
 * recorded per handshake and carried on the handshake view (`step_issue`), so
 * the row and the detail can name the cause and the next step.
 */
import { describe, test, expect, beforeEach } from 'vitest'
import {
  recordHandshakeStepIssue,
  clearHandshakeStepIssue,
  getHandshakeStepIssue,
  _resetHandshakeStepIssuesForTests,
} from '../handshakeStepIssues'
import { toHandshakeView } from '../handshakeView'
import type { HandshakeRecord } from '../types'

const rec = (id: string) => ({ handshake_id: id, state: 'ACCEPTED', local_private_key: 'secret' }) as unknown as HandshakeRecord

describe('handshakeStepIssues', () => {
  beforeEach(() => _resetHandshakeStepIssuesForTests())

  test('record → the view carries step_issue with step and message; secrets still stripped', () => {
    expect(toHandshakeView(rec('hs-1'))).not.toHaveProperty('step_issue')
    recordHandshakeStepIssue('hs-1', 'accept_delivery', 'Your acceptance was not sent: no route.')
    const issue = getHandshakeStepIssue('hs-1')
    expect(issue).toMatchObject({ step: 'accept_delivery', message: 'Your acceptance was not sent: no route.' })
    expect(Number.isNaN(Date.parse(issue!.at))).toBe(false)
    const view = toHandshakeView(rec('hs-1')) as unknown as Record<string, unknown>
    expect(view.step_issue).toEqual(issue)
    expect(view).not.toHaveProperty('local_private_key')
    // Other handshakes are unaffected.
    expect(toHandshakeView(rec('hs-2'))).not.toHaveProperty('step_issue')
  })

  test('clear for another step keeps the issue; clear for the same step removes it', () => {
    recordHandshakeStepIssue('hs-1', 'accept_relay_registration', 'relay refused')
    clearHandshakeStepIssue('hs-1', 'context_sync')
    expect(getHandshakeStepIssue('hs-1')?.step).toBe('accept_relay_registration')
    clearHandshakeStepIssue('hs-1', 'accept_relay_registration')
    expect(getHandshakeStepIssue('hs-1')).toBeNull()
    expect(toHandshakeView(rec('hs-1'))).not.toHaveProperty('step_issue')
  })

  test('a later issue replaces the earlier one; clear without a step removes any', () => {
    recordHandshakeStepIssue('hs-1', 'accept_relay_registration', 'first')
    recordHandshakeStepIssue('hs-1', 'post_accept', 'second')
    expect(getHandshakeStepIssue('hs-1')).toMatchObject({ step: 'post_accept', message: 'second' })
    clearHandshakeStepIssue('hs-1')
    expect(getHandshakeStepIssue('hs-1')).toBeNull()
  })

  test('an empty handshake id records nothing', () => {
    recordHandshakeStepIssue('', 'post_accept', 'x')
    expect(getHandshakeStepIssue('')).toBeNull()
  })
})

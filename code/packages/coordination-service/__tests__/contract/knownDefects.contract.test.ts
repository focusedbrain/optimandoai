/**
 * Known defects of the relay as it is today (supplement S2.3): recorded, not adapted to and not
 * fixed in this work. Each entry says whether it can be observed from outside.
 *
 *  - Observable without harming the test process: a test with the CORRECT expectation, marked
 *    `test.fails`. It passes while the defect exists; if the defect disappears (fixed on purpose
 *    or changed by accident) the test turns red and must be looked at.
 *  - Observable only by crashing the relay process (which is the test process): `test.skip`
 *    with the reason.
 *  - Not observable from outside (needs time travel or fault injection): listed in
 *    KNOWN_DEFECTS only.
 *
 * Fixing any of them is a separate task with its own decision; it is a change of client-visible
 * behaviour for the ones marked observable.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { startRelay, post, token, uid, hsId, postCapsule, v4Capsule, connectReady, type Relay } from './harness'

export const KNOWN_DEFECTS = [
  { id: 'KD-1', observable: 'crashes', summary: 'A JSON null body crashes the request handler (unhandled rejection, no answer) on POST /beap/system-event, /beap/handshake-health-report and /api/coordination/register-pairing-code.' },
  { id: 'KD-2', observable: 'no', summary: 'A storage error on a path without try/catch (handshake registry lookups, pairing resolve paths outside the guarded calls, WS drain) escapes as an unhandled rejection.' },
  { id: 'KD-3', observable: 'no', summary: 'The token cache keeps a validated JWT for 5 minutes regardless of its exp, so a token is accepted up to 5 minutes after it expired.' },
  { id: 'KD-4', observable: 'yes', summary: 'Re-registering an existing handshake overwrites initiator_user_id/acceptor_user_id: a third user who names himself in the body takes over a side of someone else\'s handshake.' },
  { id: 'KD-5', observable: 'no', summary: 'Resolved (Q7): handshake registrations are no longer removed by inactivity.' },
  { id: 'KD-6', observable: 'yes', summary: 'POST /beap/system-event has no authorization: any authenticated user can push a system_event frame to any other user.' },
  { id: 'KD-7', observable: 'no', summary: 'Resolved (wire contract 4): a beap_ingest_ack whose route is gone (capsule acknowledged, forwarding stub removed) is answered with beap_ingest_ack_refused instead of being dropped.' },
  { id: 'KD-8', observable: 'no', summary: 'If markPushed throws after the frame was sent, the sender gets 202 (queued) although the frame was delivered live.' },
  { id: 'KD-9', observable: 'no-stable', summary: 'The sandbox context_sync limiter counts a request before later checks refuse it (429 tier limit, 422), so refused requests use up the sandbox window. The limiter is per process and its window is set by environment, so the suite does not pin it.' },
  { id: 'KD-10', observable: 'no', summary: 'Token cache, health reports and pairing codes are never cleaned up.' },
] as const

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

describe('known defects', () => {
  test.skip('KD-1: a JSON null body is answered with 400 (today: handler crashes, no answer)', async () => {
    for (const path of ['/beap/system-event', '/beap/handshake-health-report', '/api/coordination/register-pairing-code']) {
      const r = await post(relay, path, token(uid()), 'null', 'application/json')
      expect(r.status).toBe(400)
    }
  })

  test.fails('KD-4: a third user cannot take over a side of an existing handshake', async () => {
    const a = uid('a')
    const b = uid('b')
    const mallory = uid('m')
    const id = hsId()
    expect((await post(relay, '/beap/register-handshake', token(a), { handshake_id: id, initiator_user_id: a, acceptor_user_id: b })).status).toBe(200)
    const takeover = await post(relay, '/beap/register-handshake', token(mallory), {
      handshake_id: id,
      initiator_user_id: mallory,
      acceptor_user_id: b,
    })
    const send = await postCapsule(relay, token(mallory), v4Capsule(id))
    // Correct: the takeover is refused, or at least gives no right to send.
    expect(takeover.status === 403 || send.status === 403).toBe(true)
    expect(send.status).toBe(403)
  })

  test.fails('KD-6: a user cannot push a system event to another user', async () => {
    const target = uid('t')
    const c = await connectReady(relay, target)
    const r = await post(relay, '/beap/system-event', token(uid('other')), { target_user_id: target, event: 'tier_changed' })
    await c.close()
    expect(r.status).toBe(403)
  })
})

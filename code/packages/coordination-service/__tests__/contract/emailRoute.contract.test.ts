/**
 * Contract: delivery to a party known only by its e-mail address (decision D-A).
 *
 * The relay never stores an e-mail address. A handshake side registered with an address (the
 * other company's account id is not known yet) is stored as the address's keyed fingerprint. The
 * recipient's own login reaches it through the fingerprint of the address its identity provider
 * reports as verified (test identities: <user>@test.com, verified). One normalisation is used on
 * both sides: case, surrounding whitespace and Unicode form do not matter.
 *
 * Decided changes of behaviour pinned here: an e-mail side is taken over only by the account whose
 * verified address matches (typed refusal otherwise), an account id is never replaced by an
 * address, and a malformed address in a user id field is refused with a typed 400.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import {
  startRelay,
  post,
  token,
  uid,
  hsId,
  connect,
  sleep,
  settle,
  v4Capsule,
  postCapsule,
  type Relay,
} from './harness'

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

const register = (caller: string, body: Record<string, unknown>) =>
  post(relay, '/beap/register-handshake', token(caller), body)

describe('e-mail routes (D-A: fingerprints, never addresses)', () => {
  test('a capsule for a side named by its address reaches that account; the ACK removes it', async () => {
    const ini = uid('ini')
    const acc = uid('acc')
    const id = hsId()
    // The sender types the address with other case and surrounding whitespace (the Unicode form
    // is pinned in emailRoute.test.ts).
    const r = await register(ini, {
      handshake_id: id,
      initiator_user_id: ini,
      acceptor_user_id: `  ${acc.toUpperCase()}@Test.COM `,
      initiator_email: `${ini}@test.com`,
      acceptor_email: `${acc}@test.com`,
    })
    expect(r.status).toBe(200)
    const sent = await postCapsule(relay, token(ini), v4Capsule(id))
    expect(sent.status).toBe(202)

    const c = await connect(relay, { token: token(acc) })
    const [f] = await c.waitForCount('capsule', 1)
    expect(f.capsule).toEqual(JSON.parse(sent.sent))
    c.ack([f.id])
    await sleep(100)
    await c.close()

    const again = await connect(relay, { token: token(acc) })
    await settle(150)
    expect(again.of('capsule')).toHaveLength(0)
    await again.close()

    // Another account never sees it, whatever it registers.
    const other = await connect(relay, { token: token(uid('oth')) })
    await settle(100)
    expect(other.of('capsule')).toHaveLength(0)
    await other.close()
  })

  test('the account with the matching verified address takes the side over; then it can send', async () => {
    const ini = uid('ini')
    const acc = uid('acc')
    const id = hsId()
    expect((await register(ini, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: `${acc}@test.com` })).status).toBe(200)
    // Before the take-over the e-mail side is no sender.
    expect((await postCapsule(relay, token(acc), v4Capsule(id))).status).toBe(403)

    const take = await register(acc, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: acc })
    expect(take.status).toBe(200)
    expect((await postCapsule(relay, token(acc), v4Capsule(id))).status).toBe(202)

    // A later registration naming the side by its address again does not replace the account.
    expect((await register(ini, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: `${acc}@test.com` })).status).toBe(200)
    expect((await postCapsule(relay, token(acc), v4Capsule(id))).status).toBe(202)
  })

  test('an account whose verified address does not match is refused with a typed result', async () => {
    const ini = uid('ini')
    const acc = uid('acc')
    const intruder = uid('int')
    const id = hsId()
    expect((await register(ini, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: `${acc}@test.com` })).status).toBe(200)
    const r = await register(intruder, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: intruder })
    expect(r.status).toBe(403)
    expect(r.json).toEqual({ error: 'email_route_mismatch' })
    // The rightful account still takes it over.
    expect((await register(acc, { handshake_id: id, initiator_user_id: ini, acceptor_user_id: acc })).status).toBe(200)
  })

  test('a malformed address in a user id field is refused with a typed 400', async () => {
    const ini = uid('ini')
    for (const bad of ['@test.com', 'acc@', 'a@b@test.com', 'a b@test.com']) {
      const r = await register(ini, { handshake_id: hsId(), initiator_user_id: ini, acceptor_user_id: bad })
      expect(r.status, bad).toBe(400)
      expect(r.json?.error, bad).toBe('invalid_email_route')
      expect(r.json?.field, bad).toBe('acceptor_user_id')
      expect(JSON.stringify(r.json), bad).not.toContain(bad)
    }
  })
})

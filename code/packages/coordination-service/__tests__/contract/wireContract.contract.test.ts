/**
 * Contract: the relay wire contract version (S3.1). The literal below is the contract version these
 * tests pin. Changing RELAY_WIRE_CONTRACT_VERSION without updating this suite fails here.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { startRelay, get, connect, token, uid, crossHandshake, postCapsule, v4Capsule, type Relay } from './harness'

// 2: decision D-A (e-mail fingerprints; see emailRoute.contract.test.ts).
// 3: decision D-B (login token only in the Authorization header; see delivery.contract.test.ts).
// 4: delete on acknowledgement (typed beap_ingest_ack_refused; see ingestAckStub.contract.test.ts).
const PINNED_WIRE_CONTRACT_VERSION = 5

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

describe('wire contract version', () => {
  test('GET /health reports it next to the build', async () => {
    const r = await get(relay, '/health')
    expect(r.status).toBe(200)
    expect(r.json.wire_contract_version).toBe(PINNED_WIRE_CONTRACT_VERSION)
    expect(typeof r.json.build.commit).toBe('string')
  })

  test('the first frame of every WebSocket session is relay_hello with the version and commit', async () => {
    const user = uid('wc')
    for (const deviceId of ['dev-a', 'dev-b', 'dev-a']) {
      const c = await connect(relay, { token: token(user), deviceId })
      const hello = await c.waitForHello()
      expect(c.firstFrameType()).toBe('relay_hello')
      expect(hello).toEqual({
        type: 'relay_hello',
        wire_contract_version: PINNED_WIRE_CONTRACT_VERSION,
        commit: expect.any(String),
      })
      expect(c.hellos).toHaveLength(1)
      await c.close()
    }
  })

  test('the hello comes before the capsules drained on connect', async () => {
    const h = await crossHandshake(relay)
    const sent = await postCapsule(relay, token(h.initiator), v4Capsule(h.id))
    expect(sent.status).toBe(202)
    const c = await connect(relay, { token: token(h.acceptor) })
    const [f] = await c.waitForCount('capsule', 1)
    expect(c.firstFrameType()).toBe('relay_hello')
    expect(c.hellos).toHaveLength(1)
    c.ack([f.id])
    await c.close()
  })
})

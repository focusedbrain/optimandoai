/**
 * Contract: the monthly quota per sender.
 *
 * Decision F5 (relay on PostgreSQL): the monthly quota is kept in the store and survives a
 * restart of the relay. This is a decided change of behaviour: before, the monthly counter lived
 * in memory and started afresh with every restart. The per-minute window still restarts with the
 * process (capsule.contract.test.ts), which this test uses to reach the monthly limit quickly.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import {
  startRelay,
  post,
  token,
  uid,
  hsId,
  devId,
  registerHandshake,
  v4Capsule,
  postCapsule,
  p2pSignal,
  type Relay,
  type Handshake,
} from './harness'

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

const FREE_PER_MONTH = 100
const FREE_PER_MINUTE = 5

describe('monthly quota (F5: kept in the store, survives a restart)', () => {
  test(
    'a free sender gets the 101st capsule of the month refused, across restarts; signals count too, ICE does not',
    async () => {
      const sender = uid('snd')
      // Three recipients, so no recipient reaches the 50-stored limit on the way.
      const hs: Handshake[] = []
      for (let i = 0; i < 3; i++) {
        const h: Handshake = { id: hsId(), initiator: sender, acceptor: uid('rcp'), initiatorDevice: devId('di'), acceptorDevice: devId('da') }
        expect((await registerHandshake(relay, sender, { ...h, tier: 'free' })).status).toBe(200)
        hs.push(h)
      }
      const tok = token(sender, 'free')

      let accepted = 0
      while (accepted < FREE_PER_MONTH) {
        for (let k = 0; k < FREE_PER_MINUTE && accepted < FREE_PER_MONTH; k++) {
          const r = await postCapsule(relay, tok, v4Capsule(hs[accepted % 3].id, 'context_sync'))
          expect(r.status, `capsule ${accepted + 1}`).toBe(202)
          accepted++
        }
        // A new process: the minute window starts afresh, the monthly count does not.
        await relay.stop()
        await relay.restart()
      }

      const refused = await postCapsule(relay, tok, v4Capsule(hs[0].id, 'context_sync'))
      expect(refused.status).toBe(429)
      expect(refused.json).toEqual({
        error: 'Rate limit exceeded',
        limit: `${FREE_PER_MONTH}/month`,
        tier: 'free',
        upgrade_url: 'https://optirando.com/pricing',
      })

      // Still refused after another restart.
      await relay.stop()
      await relay.restart()
      expect((await postCapsule(relay, tok, v4Capsule(hs[1].id, 'context_sync'))).status).toBe(429)

      // A signal (not ICE) counts against the same quota.
      const sig = await post(relay, '/beap/p2p-signal', tok, p2pSignal(hs[2]))
      expect(sig.status).toBe(429)
      expect(sig.json).toEqual({ error: 'Rate limit exceeded' })

      // ICE candidates are not metered.
      const ice = await post(relay, '/beap/p2p-signal', tok, p2pSignal(hs[2], { type: 'p2p_inference_ice', extra: { candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host' } }))
      expect([200, 202]).toContain(ice.status)

      // Another sender is not affected.
      const other: Handshake = { id: hsId(), initiator: uid('snd'), acceptor: uid('rcp') }
      expect((await registerHandshake(relay, other.initiator, { ...other, tier: 'free' })).status).toBe(200)
      expect((await postCapsule(relay, token(other.initiator, 'free'), v4Capsule(other.id, 'context_sync'))).status).toBe(202)
    },
    120_000,
  )
})

/** A message capsule of the largest size is delivered over the WebSocket unchanged. */
import { test, expect } from 'vitest'
import { randomBytes } from 'node:crypto'
import WebSocket from 'ws'
import { startRelay, crossHandshake, connectReady, postCapsule, messagePackage, token, get } from './contract/harness'
test('largest allowed message capsule reaches the client whole', async () => {
  const relay = await startRelay(); const h = await crossHandshake(relay); const c = await connectReady(relay, h.acceptor)
  const pkg: any = messagePackage(h.id); const b = (n: number) => randomBytes(n).toString('base64url')
  pkg.payload = { chunks: Array.from({ length: 28 }, () => ({ nonce: b(12), ct: b(262144 + 16) })), ct_sha256: Array.from({ length: 28 }, () => b(32)), plain_bytes: 28 * 262144 }
  const r = await postCapsule(relay, token(h.initiator), pkg)
  expect(r.status).toBe(200)
  const f = await c.waitFor((x) => x.type === 'capsule', 15000)
  expect(JSON.stringify(f.capsule) === JSON.stringify(JSON.parse(r.sent))).toBe(true); c.ack([f.id])
  await new Promise((x) => setTimeout(x, 700)); expect(Number((await get(relay, '/health')).json.pending_capsules)).toBe(0); expect(c.ws.readyState).toBe(WebSocket.OPEN)
  await relay.dispose()
}, 40000)

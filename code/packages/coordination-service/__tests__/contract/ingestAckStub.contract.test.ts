/**
 * Contract suite — delete on acknowledgement (wire contract version 4).
 *
 * At the ACK the capsule and its content are deleted. If the receiver's beap_ingest_ack was not
 * forwarded yet, the relay keeps a stub with only the fields needed to forward it; the stub goes
 * when the ingest ack is forwarded (at the latest one hour after the ACK, see the store tests).
 * A beap_ingest_ack whose route is gone is answered with beap_ingest_ack_refused, not dropped.
 * Runs on both stores like every contract test.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import {
  startRelay,
  token,
  uid,
  crossHandshake,
  postCapsule,
  messagePackage,
  connectReady,
  settle,
  type Relay,
  type Client,
} from './harness'

let relay: Relay
beforeAll(async () => {
  relay = await startRelay()
})
afterAll(async () => {
  await relay.dispose()
})

const ingestAck = (c: Client, relayId: string, handshakeId: string) =>
  c.send({ type: 'beap_ingest_ack', relay_id: relayId, handshake_id: handshakeId, row_id: 'row-1', status: 'ok' })

const refused = (relayId: string, handshakeId: string) => ({
  type: 'beap_ingest_ack_refused',
  relay_id: relayId,
  handshake_id: handshakeId,
  row_id: 'row-1',
  reason: 'ingest_ack_route_gone',
})

describe('delete on acknowledgement and the ingest-ack stub', () => {
  test('an ingest ack for an unknown capsule, or from someone who is not its recipient, is refused alike', async () => {
    const h = await crossHandshake(relay)
    const sender = await connectReady(relay, h.initiator)
    const recipient = await connectReady(relay, h.acceptor)
    const stranger = await connectReady(relay, uid('x'))
    await postCapsule(relay, token(h.initiator), messagePackage(h.id))
    const [f] = await recipient.waitForCount('capsule', 1)
    const unknown = '00000000-0000-4000-8000-000000000000'
    ingestAck(recipient, unknown, h.id)
    ingestAck(stranger, f.id, h.id)
    expect(await recipient.waitFor((x) => x.type === 'beap_ingest_ack_refused')).toEqual(refused(unknown, h.id))
    expect(await stranger.waitFor((x) => x.type === 'beap_ingest_ack_refused')).toEqual(refused(f.id, h.id))
    await settle()
    expect(sender.of('beap_ingest_ack')).toHaveLength(0)
    await Promise.all([sender.close(), recipient.close(), stranger.close()])
  })

  test('ingest ack before the ACK (the app\'s order): forwarded; after the ACK nothing of the capsule is left', async () => {
    const h = await crossHandshake(relay)
    const sender = await connectReady(relay, h.initiator)
    const recipient = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), messagePackage(h.id))
    const [f] = await recipient.waitForCount('capsule', 1)
    ingestAck(recipient, f.id, h.id)
    await sender.waitFor((x) => x.type === 'beap_ingest_ack')
    await settle()
    recipient.ack([f.id])
    await settle()
    // No stub was kept: the same ingest ack again finds no route.
    ingestAck(recipient, f.id, h.id)
    expect(await recipient.waitFor((x) => x.type === 'beap_ingest_ack_refused')).toEqual(refused(f.id, h.id))
    await settle()
    expect(sender.of('beap_ingest_ack')).toHaveLength(1)
    await Promise.all([sender.close(), recipient.close()])
  })

  test('ACK before the ingest ack: the stub forwards it once and is then gone; the capsule is not delivered again', async () => {
    const h = await crossHandshake(relay)
    const sender = await connectReady(relay, h.initiator)
    const recipient = await connectReady(relay, h.acceptor)
    await postCapsule(relay, token(h.initiator), messagePackage(h.id))
    const [f] = await recipient.waitForCount('capsule', 1)
    recipient.ack([f.id])
    await settle()
    ingestAck(recipient, f.id, h.id)
    expect(await sender.waitFor((x) => x.type === 'beap_ingest_ack')).toEqual({
      type: 'beap_ingest_ack',
      relay_id: f.id,
      handshake_id: h.id,
      row_id: 'row-1',
      status: 'ok',
    })
    await settle()
    ingestAck(recipient, f.id, h.id)
    expect(await recipient.waitFor((x) => x.type === 'beap_ingest_ack_refused')).toEqual(refused(f.id, h.id))
    await recipient.close()
    const again = await connectReady(relay, h.acceptor)
    await settle()
    expect(again.of('capsule')).toHaveLength(0)
    await Promise.all([sender.close(), again.close()])
  })
})

/**
 * Decision D-A: the one normalisation of an e-mail address, its keyed fingerprint, and the
 * routing key file. Both sides (the sender's registration of the other party and the recipient's
 * own login) go through these functions; a change here would make delivery fail, so the
 * normalisation and the fingerprint are pinned.
 */
import { describe, it, expect } from 'vitest'
import { createHmac } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeEmailForRouting,
  makeRoutingKeys,
  loadRoutingKeys,
  isEmailRoute,
  routeForLog,
  RoutingKeyError,
} from '../src/emailRoute.js'
import {
  decideRegistration,
  INVITATION_OPEN_SECONDS,
  type HandshakeEntry,
  type RegistrationInput,
} from '../src/handshakeRegistry.js'

const K1 = Buffer.alloc(32, 1)
const K2 = Buffer.alloc(32, 2)
const keys = (active = 1) => makeRoutingKeys(active, new Map([[1, K1], [2, K2]]))
const norm = (s: unknown) => {
  const n = normalizeEmailForRouting(s)
  return n.ok ? n.value : `!${n.reason}`
}

describe('normalizeEmailForRouting (pinned)', () => {
  it('lower case, locale independent', () => {
    expect(norm('Alice.Smith@Example.COM')).toBe('alice.smith@example.com')
    expect(norm('\u0130STANBUL@EXAMPLE.COM')).toBe('i\u0307stanbul@example.com')
  })
  it('surrounding whitespace removed; inner whitespace refused', () => {
    expect(norm('  bob@example.com\t\n')).toBe('bob@example.com')
    expect(norm(' bob@example.com ')).toBe('bob@example.com')
    expect(norm('b ob@example.com')).toBe('!not_an_address')
  })
  it('Unicode NFC: composed and decomposed forms are the same address', () => {
    const composed = 'josé@example.com'
    const decomposed = 'josé@example.com'
    expect(composed).not.toBe(decomposed)
    expect(norm(composed)).toBe(norm(decomposed))
    expect(norm(decomposed)).toBe('josé@example.com')
  })
  it('refuses what is not one address', () => {
    expect(norm(undefined)).toBe('!not_a_string')
    expect(norm(42)).toBe('!not_a_string')
    expect(norm('   ')).toBe('!empty')
    expect(norm('no-at-sign')).toBe('!not_an_address')
    expect(norm('@example.com')).toBe('!not_an_address')
    expect(norm('bob@')).toBe('!not_an_address')
    expect(norm('a@b@example.com')).toBe('!not_an_address')
    expect(norm('bob\u0000@example.com')).toBe('!control_character')
  })
})

describe('fingerprints', () => {
  it('format, stability and the key: pinned value for a fixed key', () => {
    const fp = keys().fingerprint('alice@example.com')
    expect(isEmailRoute(fp)).toBe(true)
    expect(fp).toBe('efp1:' + createHmac('sha256', K1).update('wrdesk-relay/email-route/v1\0alice@example.com').digest('hex'))
    expect(keys().fingerprint('alice@example.com')).toBe(fp)
    expect(keys().fingerprint('bob@example.com')).not.toBe(fp)
    expect(fp).not.toContain('alice')
  })
  it('both sides meet: the registered address and the login address give the same fingerprint', () => {
    const k = keys()
    const registered = normalizeEmailForRouting('  ALICE@Example.com ')
    const login = normalizeEmailForRouting('alice@example.com')
    expect(registered.ok && login.ok).toBe(true)
    if (registered.ok && login.ok) expect(k.candidates(login.value)).toContain(k.fingerprint(registered.value))
  })
  it('rotation: new fingerprints use the active version; lookups try every version in the file', () => {
    const before = keys(1).fingerprint('alice@example.com')
    const after = keys(2)
    expect(after.fingerprint('alice@example.com').startsWith('efp2:')).toBe(true)
    expect(after.candidates('alice@example.com')).toContain(before)
    expect(after.candidates('alice@example.com')[0]).toBe(after.fingerprint('alice@example.com'))
  })
  it('routeForLog never shows an address and shortens a fingerprint', () => {
    expect(routeForLog('alice@example.com')).toBe('[email address]')
    expect(routeForLog('sub-123')).toBe('sub-123')
    const fp = keys().fingerprint('alice@example.com')
    expect(routeForLog(fp)!.length).toBeLessThan(fp.length)
    expect(routeForLog(null)).toBeNull()
  })
})

describe('routing key file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coord-rk-'))
  const file = (name: string, content: string, mode = 0o600) => {
    const p = join(dir, name)
    writeFileSync(p, content, { mode })
    return p
  }
  const good = JSON.stringify({ active: 2, keys: { '1': K1.toString('base64'), '2': K2.toString('base64') } })

  it('reads the versions and the active one', () => {
    const k = loadRoutingKeys(file('good.json', good), 'win32')
    expect(k.active).toBe(2)
    expect(k.versions).toEqual([2, 1])
  })
  it('refuses a missing file, bad JSON, a missing active version and a key that is not 32 bytes', () => {
    expect(() => loadRoutingKeys(join(dir, 'none.json'), 'win32')).toThrow(RoutingKeyError)
    expect(() => loadRoutingKeys(file('bad.json', '{'), 'win32')).toThrow(/not valid JSON/)
    expect(() => loadRoutingKeys(file('noactive.json', JSON.stringify({ active: 3, keys: { '1': K1.toString('base64') } })), 'win32')).toThrow(/active version 3/)
    expect(() => loadRoutingKeys(file('short.json', JSON.stringify({ active: 1, keys: { '1': 'AAAA' } })), 'win32')).toThrow(/not 32 bytes/)
  })
  it('on POSIX refuses a file others can read; no error shows key material', () => {
    const p = file('loose.json', good, 0o644)
    let msg = ''
    try {
      loadRoutingKeys(p, 'linux')
    } catch (e) {
      msg = (e as Error).message
    }
    expect(msg).toMatch(/owner only/)
    expect(msg).not.toContain(K1.toString('base64'))
  })
})

describe('decideRegistration (the rule both stores apply)', () => {
  const k = keys()
  const route = k.fingerprint('bob@example.com')
  const bob = { sub: 'bob', iss: 'i', emailRoutes: k.candidates('bob@example.com'), emailVerified: true }
  const alice = { sub: 'alice', iss: 'i' }
  const NOW = Date.parse('2026-12-12T12:00:00.000Z')
  const row = (over: Partial<HandshakeEntry> = {}): HandshakeEntry => ({
    handshake_id: 'hs-1',
    initiator_user_id: 'alice',
    acceptor_user_id: route,
    initiator_device_id: 'da',
    acceptor_device_id: null,
    initiator_device_role: null,
    acceptor_device_role: null,
    initiator_device_name: null,
    acceptor_device_name: null,
    initiator_iss: 'i',
    acceptor_iss: null,
    invitation_expires_at: new Date(NOW + 1000).toISOString(),
    created_at: new Date(NOW - 1000).toISOString(),
    ...over,
  })
  const body = (over: Partial<RegistrationInput> = {}): RegistrationInput => ({
    handshakeId: 'hs-1',
    initiatorUserId: 'alice',
    acceptorUserId: 'bob',
    ...over,
  })

  it('a new row with an e-mail side is an invitation open for 30 days', () => {
    const d = decideRegistration(null, body({ acceptorUserId: route }), alice, NOW)
    expect(d.ok && d.row.invitation_expires_at).toBe(new Date(NOW + INVITATION_OPEN_SECONDS * 1000).toISOString())
    const plain = decideRegistration(null, body(), alice, NOW)
    expect(plain.ok && plain.row.invitation_expires_at).toBeNull()
  })

  it('an e-mail side is taken by the account with the matching verified address, while the invitation is open', () => {
    const d = decideRegistration(row(), body({ acceptorDeviceId: 'db' }), bob, NOW)
    expect(d.ok && [d.row.acceptor_user_id, d.row.acceptor_iss, d.row.acceptor_device_id, d.row.invitation_expires_at]).toEqual([
      'bob',
      'i',
      'db',
      null,
    ])
  })

  it('typed refusals: no verified address, another address, a closed invitation', () => {
    expect(decideRegistration(row(), body(), { ...bob, emailRoutes: [], emailVerified: false }, NOW)).toEqual({ ok: false, reason: 'email_not_verified' })
    expect(decideRegistration(row(), body(), { ...bob, emailRoutes: k.candidates('eve@example.com') }, NOW)).toEqual({ ok: false, reason: 'email_route_mismatch' })
    expect(decideRegistration(row({ invitation_expires_at: new Date(NOW).toISOString() }), body(), bob, NOW)).toEqual({ ok: false, reason: 'invitation_expired' })
  })

  it('an account that is not a party changes nothing, whichever side it names', () => {
    const accounts = row({ acceptor_user_id: 'bob', invitation_expires_at: null })
    const carol = { sub: 'carol', iss: 'i', emailRoutes: k.candidates('bob@example.com'), emailVerified: true }
    for (const b of [body({ acceptorUserId: 'carol' }), body({ initiatorUserId: 'carol' }), body({ initiatorUserId: 'carol', acceptorUserId: 'alice' })]) {
      expect(decideRegistration(accounts, b, carol, NOW)).toEqual({ ok: false, reason: 'handshake_not_party' })
    }
    // Naming the invited side's fingerprint owner is not enough when the caller names itself on the other side.
    expect(decideRegistration(row(), body({ initiatorUserId: 'carol', acceptorUserId: 'alice' }), carol, NOW)).toEqual({ ok: false, reason: 'handshake_not_party' })
  })

  it('a party changes only its own side; the other side is reported, not applied', () => {
    const accounts = row({ acceptor_user_id: 'bob', acceptor_device_id: 'db', invitation_expires_at: null })
    const d = decideRegistration(accounts, body({ acceptorUserId: 'carol', initiatorDeviceId: 'da2', acceptorDeviceId: 'dx' }), alice, NOW)
    expect(d.ok && [d.row.initiator_device_id, d.row.acceptor_user_id, d.row.acceptor_device_id]).toEqual(['da2', 'bob', 'db'])
    expect(d.ok && d.ignored).toEqual(['acceptor_user_id', 'acceptor_device_id'])
    // An account id is never replaced by an e-mail route.
    const back = decideRegistration(accounts, body({ acceptorUserId: route }), alice, NOW)
    expect(back.ok && [back.row.acceptor_user_id, back.ignored]).toEqual(['bob', ['acceptor_user_id']])
  })

  it('one account on both sides (internal) changes both sides', () => {
    const internal = row({ acceptor_user_id: 'alice', acceptor_device_id: 'd2', invitation_expires_at: null })
    const d = decideRegistration(internal, body({ acceptorUserId: 'alice', initiatorDeviceId: 'n1', acceptorDeviceId: 'n2' }), alice, NOW)
    expect(d.ok && [d.row.initiator_device_id, d.row.acceptor_device_id, d.ignored]).toEqual(['n1', 'n2', []])
  })

  it('only the initiator renews an invitation, also a closed one', () => {
    const closed = row({ invitation_expires_at: new Date(NOW - 1).toISOString() })
    const d = decideRegistration(closed, body({ acceptorUserId: route, renewInvitation: true }), alice, NOW)
    expect(d.ok && [d.row.invitation_expires_at, d.ignored]).toEqual([new Date(NOW + INVITATION_OPEN_SECONDS * 1000).toISOString(), []])
    const taken = row({ acceptor_user_id: 'bob', invitation_expires_at: null })
    const n = decideRegistration(taken, body({ renewInvitation: true }), bob, NOW)
    expect(n.ok && [n.row.invitation_expires_at, n.ignored]).toEqual([null, ['renew_invitation']])
  })
})

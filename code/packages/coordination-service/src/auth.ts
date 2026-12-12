/**
 * Coordination Service — OIDC token validation via auth.optirando.com
 * Fail-close: rejects on JWKS/storage failure. No fallback authentication.
 */

import * as jose from 'jose'
import { createHash } from 'node:crypto'
import { resolveRelayTier } from './tierResolution.js'
import { normalizeEmailForRouting, type RoutingKeys } from './emailRoute.js'

// Production startup guard — refuse to run with TEST_MODE in production
if (process.env.COORD_TEST_MODE === '1') {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: COORD_TEST_MODE is enabled in production. Refusing to start.')
    process.exit(1)
  }
  console.warn('⚠️  TEST_MODE active — auth is bypassed. Do not use in production.')
}

export interface ValidatedIdentity {
  userId: string
  /**
   * OIDC issuer the token was verified against. Load-bearing for full-claim
   * identity binding [VII.3.8–3.10]: downstream checks must never compare
   * `userId` (sub) alone across realms.
   */
  iss: string
  /**
   * Fingerprints of the caller's address under every routing key version (decision D-A), empty when
   * the identity provider reports no verified address. The address itself is not kept.
   */
  emailRoutes: readonly string[]
  /** Whether the token carried an address the identity provider reports as verified. */
  emailVerified: boolean
  tier: string
}

/** Validated identities are cached in memory only (one relay instance, F5); never in the database. */
const CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_MAX_ENTRIES = 10_000

/**
 * Increment when the identity/tier-resolution algorithm changes.
 * Old cache rows hash to unreachable keys and expire naturally via TTL;
 * no DB migration or operational coordination is needed at deploy time.
 * Exported so tests can verify the versioning invariant.
 *
 * v3: issuer became part of ValidatedIdentity; the cache key now also binds
 * the configured issuer so a config change can never resurrect identities
 * validated against a different realm.
 */
export const RESOLVER_VERSION = 3

export interface AuthAdapter {
  extractBearerToken(authHeader: string | undefined): string | null
  validateOidcToken(token: string): Promise<ValidatedIdentity | null>
  checkJwksHealth(): Promise<boolean>
}

export function createAuth(
  config: { oidc_issuer: string; oidc_jwks_url: string; oidc_audience: string | null },
  routingKeys: RoutingKeys,
): AuthAdapter {
  let jwksCache: jose.JWTVerifyGetKey | null = null
  const cache = new Map<string, { identity: ValidatedIdentity; until: number }>()

  /** Fingerprints of a verified address; nothing for a missing, unverified or malformed one. */
  function emailRoutesFor(address: unknown, verified: boolean): { emailRoutes: string[]; emailVerified: boolean } {
    if (!verified) return { emailRoutes: [], emailVerified: false }
    const n = normalizeEmailForRouting(address)
    return n.ok ? { emailRoutes: routingKeys.candidates(n.value), emailVerified: true } : { emailRoutes: [], emailVerified: false }
  }

  async function fetchJwks(jwksUrl: string): Promise<jose.JWTVerifyGetKey> {
    const res = await fetch(jwksUrl)
    if (!res.ok) throw new Error('Failed to fetch JWKS')
    const jwks = await res.json()
    return jose.createRemoteJWKSet(new URL(jwksUrl)) as unknown as jose.JWTVerifyGetKey
  }

  async function getJwks(jwksUrl: string): Promise<jose.JWTVerifyGetKey> {
    if (!jwksCache) jwksCache = await fetchJwks(jwksUrl)
    return jwksCache
  }

  // The cache key binds the configured issuer: every cached identity was
  // verified against exactly this issuer, so `iss` can be restored from config
  // on a cache hit without persisting it (and rows from a prior issuer config
  // hash to unreachable keys).
  function tokenHash(token: string): string {
    return createHash('sha256').update(`v${RESOLVER_VERSION}:${config.oidc_issuer}:${token}`).digest('hex')
  }

  function getCachedIdentity(tokenHashVal: string): ValidatedIdentity | null {
    const hit = cache.get(tokenHashVal)
    if (!hit) return null
    if (hit.until <= Date.now()) {
      cache.delete(tokenHashVal)
      return null
    }
    return hit.identity
  }

  function cacheIdentity(tokenHashVal: string, identity: ValidatedIdentity, expUnixSeconds: unknown): void {
    const exp = typeof expUnixSeconds === 'number' ? expUnixSeconds * 1000 : Infinity
    const until = Math.min(Date.now() + CACHE_TTL_MS, exp)
    if (until <= Date.now()) return
    if (cache.size >= CACHE_MAX_ENTRIES) {
      const now = Date.now()
      for (const [k, v] of cache) if (v.until <= now) cache.delete(k)
      while (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string)
    }
    cache.set(tokenHashVal, { identity, until })
  }

  return {
    extractBearerToken(authHeader: string | undefined): string | null {
      if (!authHeader?.startsWith('Bearer ')) return null
      return authHeader.slice(7).trim() || null
    },

    async validateOidcToken(token: string): Promise<ValidatedIdentity | null> {
      if (process.env.COORD_TEST_MODE === '1' && token.startsWith('test-')) {
        const parts = token.slice(5).split('-')
        const userId = parts[0] || 'test-user'
        const tier = parts[1] || 'pro'
        // Test identities carry a verified address <user>@test.com.
        return { userId, iss: config.oidc_issuer, ...emailRoutesFor(`${userId}@test.com`, true), tier }
      }

      const hash = tokenHash(token)
      const cached = getCachedIdentity(hash)
      if (cached) return cached

      try {
        const JWKS = await getJwks(config.oidc_jwks_url)
        const verifyOptions: jose.JWTVerifyOptions = { issuer: config.oidc_issuer }
        if (config.oidc_audience?.trim()) verifyOptions.audience = config.oidc_audience.trim()
        const { payload } = await jose.jwtVerify(token, JWKS, verifyOptions)

        const sub = payload.sub
        const email = typeof payload.email === 'string' ? payload.email : (payload.email as string[])?.[0] ?? ''
        const tier = resolveRelayTier(payload as Record<string, unknown>)

        if (!sub || typeof sub !== 'string') return null
        // U+0000 in an identity field is not accepted (F6).
        if ([sub, email, tier].some((v) => typeof v === 'string' && v.includes('\u0000'))) return null

        const identity: ValidatedIdentity = {
          userId: sub,
          // jwtVerify enforced issuer === config.oidc_issuer above.
          iss: config.oidc_issuer,
          // D-A: only an address the identity provider reports as verified routes anything.
          ...emailRoutesFor(email, payload.email_verified === true),
          tier,
        }
        cacheIdentity(hash, identity, payload.exp)
        return identity
      } catch {
        return null
      }
    },

    async checkJwksHealth(): Promise<boolean> {
      if (process.env.COORD_TEST_MODE === '1') return true
      try {
        await getJwks(config.oidc_jwks_url)
        return true
      } catch {
        return false
      }
    },
  }
}

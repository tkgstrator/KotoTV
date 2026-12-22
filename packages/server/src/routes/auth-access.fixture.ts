// Fixtures for the Cloudflare Access sign-in tests (requires DATABASE_URL). Tokens are signed with a local
// key whose JWKS is served by a fetch spy.
import { afterAll, beforeEach, expect, spyOn } from 'bun:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { issueSession } from '@server/services/auth-service'
import { setAuthStoreForTests } from '@server/services/auth-store'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

const PREFIX = 'test-access-'
const DOMAIN = 'access-test.example.com'
export const TEAM = 'kototv-test.cloudflareaccess.com'
export const AUD = 'ab'.repeat(32)
export const LOGIN = 'https://login.example.com'
export const AUTHORIZE = '/api/auth/access/authorize'
export const DEVICE = { deviceName: 'iPhone', platform: 'iOS', clientName: 'KotoTV Apple' }
const original = {
  AUTH_MODE: env.AUTH_MODE,
  TRUST_PROXY: env.TRUST_PROXY,
  CF_ACCESS_TEAM_DOMAIN: env.CF_ACCESS_TEAM_DOMAIN,
  CF_ACCESS_AUD: env.CF_ACCESS_AUD,
  CF_ACCESS_AUTHORIZE_URL: env.CF_ACCESS_AUTHORIZE_URL
}

/** What the tests of one file share: reset before each test by setupAccessTests. */
export const ctx = { adminToken: '', keysFetched: [] as string[], keysDown: false }

// Generated once per process: the server caches the JWKS, so every test file has to use the same key.
const key = await generateKeyPair('RS256', { extractable: true })
export const otherKey = await generateKeyPair('RS256', { extractable: true })

export const random32 = () => randomBytes(32).toString('base64url')
export const newEmail = () => `${randomUUID()}@${DOMAIN}`
export const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
export const nowSec = () => Math.floor(Date.now() / 1000)

async function cleanup() {
  await prisma.user.deleteMany({
    where: { OR: [{ username: { startsWith: PREFIX } }, { email: { endsWith: `@${DOMAIN}` } }] }
  })
  await prisma.accessAuthCode.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } })
}

export const claimsFor = (email: string, extra: Record<string, unknown> = {}) => ({
  iss: `https://${TEAM}`,
  aud: [AUD],
  type: 'app',
  sub: randomUUID(),
  email,
  iat: nowSec(),
  nbf: nowSec(),
  exp: nowSec() + 3600,
  ...extra
})

export const sign = (claims: Record<string, unknown>, signingKey = key, alg = 'RS256') =>
  new SignJWT(claims).setProtectedHeader({ alg, kid: 'test-key', typ: 'JWT' }).sign(signingKey.privateKey)

export function authorizeQuery(overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    code_challenge: s256(random32()),
    code_challenge_method: 'S256',
    state: random32(),
    redirect_uri: 'kototv://auth/callback',
    ...overrides
  }).toString()
}

export const authorize = (query: string, jwt?: string) =>
  app.request(`${LOGIN}${AUTHORIZE}?${query}`, { headers: jwt ? { 'Cf-Access-Jwt-Assertion': jwt } : {} })

/** Go through the browser half and return what the app would be holding afterwards. */
export async function authorized(email: string, extra: Record<string, unknown> = {}) {
  const codeVerifier = random32()
  const state = random32()
  const res = await authorize(
    authorizeQuery({ code_challenge: s256(codeVerifier), state }),
    await sign(claimsFor(email, extra))
  )
  expect(res.status).toBe(302)
  const callback = new URL(res.headers.get('location') ?? '')
  expect(callback.searchParams.get('state')).toBe(state)
  return { code: callback.searchParams.get('code') ?? '', codeVerifier }
}

const send = (method: string, path: string, body: unknown, token?: string) =>
  app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  })
export const exchange = (body: object) => send('POST', '/api/auth/access/exchange', { ...DEVICE, ...body })
export const patchUser = (id: string, body: unknown) => send('PATCH', `/api/users/${id}`, body, ctx.adminToken)
export const createUser = (data: {
  email?: string
  role?: 'admin' | 'member'
  disabled?: boolean
  displayName?: string
}) =>
  prisma.user.create({
    data: { username: `${PREFIX}${randomUUID()}`, displayName: 'Family', passwordHash: 'unused', ...data }
  })
export const activeSessions = (userId: string) => prisma.userSession.count({ where: { userId, revokedAt: null } })
export const status = async () => (await (await app.request('/api/auth/status')).json()) as Record<string, unknown>

/** Register the shared hooks. Call it once at the top of each test file. */
export function setupAccessTests(): void {
  const fetchSpy = spyOn(globalThis, 'fetch')

  beforeEach(async () => {
    resetRateLimitsForTests()
    setAuthStoreForTests(null)
    Object.assign(env, {
      AUTH_MODE: 'required',
      TRUST_PROXY: false,
      CF_ACCESS_TEAM_DOMAIN: TEAM,
      CF_ACCESS_AUD: AUD,
      CF_ACCESS_AUTHORIZE_URL: `${LOGIN}${AUTHORIZE}`
    })
    ctx.keysFetched = []
    ctx.keysDown = false
    const jwk = { ...(await exportJWK(key.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' }
    fetchSpy.mockImplementation((async (url: unknown) => {
      ctx.keysFetched.push(String(url))
      return ctx.keysDown ? new Response('down', { status: 502 }) : Response.json({ keys: [jwk] })
    }) as unknown as typeof fetch)
    await cleanup()
    const admin = await createUser({ role: 'admin' })
    ctx.adminToken = (await issueSession({ user: admin, ...DEVICE })).token
  })

  afterAll(async () => {
    await cleanup()
    Object.assign(env, original)
    fetchSpy.mockRestore()
    setAuthStoreForTests(null)
  })
}

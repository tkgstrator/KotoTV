// DB-backed tests for the browser half of the Cloudflare Access sign-in: availability, host isolation and
// GET /api/auth/access/authorize. The app half is covered by auth-access.test.ts.
import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import {
  AUTHORIZE,
  authorize,
  authorized,
  authorizeQuery,
  claimsFor,
  ctx,
  exchange,
  LOGIN,
  newEmail,
  nowSec,
  otherKey,
  random32,
  setupAccessTests,
  sign,
  status,
  TEAM
} from '@server/routes/auth-access.fixture'
import { MAX_PENDING_ACCESS_CODES } from '@server/services/access-login-service'
import { hashSecret } from '@server/services/auth-service'
import { prismaAuthStore, setAuthStoreForTests } from '@server/services/auth-store'
import { SignJWT, UnsecuredJWT } from 'jose'

setupAccessTests()

describe('availability', () => {
  test('the status exposes the URL only while the sign-in is usable', async () => {
    expect(await status()).toMatchObject({ accessLoginEnabled: true, accessAuthorizeUrl: `${LOGIN}${AUTHORIZE}` })
    const disabled = { accessLoginEnabled: false, accessAuthorizeUrl: null }
    const body = { code: random32(), codeVerifier: random32() }

    env.AUTH_MODE = 'disabled'
    expect(await status()).toMatchObject(disabled)
    expect((await exchange(body)).status).toBe(503)
    env.AUTH_MODE = 'required'

    setAuthStoreForTests({ ...prismaAuthStore, countActiveAdmins: async () => 0 })
    expect(await status()).toMatchObject(disabled)
    expect((await exchange(body)).status).toBe(503)

    setAuthStoreForTests({ ...prismaAuthStore, countUsers: async () => 0 })
    expect(await status()).toMatchObject(disabled)
    for (const res of [await exchange(body), await authorize(authorizeQuery(), await sign(claimsFor(newEmail())))]) {
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ error: { code: 'SETUP_REQUIRED' } })
    }

    setAuthStoreForTests(null)
    Object.assign(env, {
      CF_ACCESS_TEAM_DOMAIN: undefined,
      CF_ACCESS_AUD: undefined,
      CF_ACCESS_AUTHORIZE_URL: undefined
    })
    expect(await status()).toMatchObject(disabled)
    expect((await authorize(authorizeQuery())).status).toBe(503)
  })
})

describe('host isolation', () => {
  test.each([
    ['GET', '/'],
    ['GET', '/index.html'],
    ['GET', '/assets/app.js'],
    ['GET', '/api/ready'],
    ['GET', '/api/auth/status'],
    ['GET', `${AUTHORIZE}/`],
    ['GET', '/api/streams/00000000-0000-4000-8000-000000000000/playlist.m3u8'],
    ['POST', '/api/auth/login'],
    ['POST', '/api/auth/access/exchange'],
    ['POST', AUTHORIZE],
    ['HEAD', AUTHORIZE],
    ['OPTIONS', AUTHORIZE]
  ])('the sign-in host refuses %s %s', async (method, path) => {
    env.TRUST_PROXY = true
    const res = await app.request(`${LOGIN}${path}`, {
      method,
      headers: { 'X-Forwarded-Host': 'tv.example.com', Authorization: `Bearer ${ctx.adminToken}` }
    })
    expect(res.status).toBe(404)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  test.each([
    'login.example.com',
    'LOGIN.example.com',
    'login.example.com:443',
    'login.example.com.'
  ])('recognizes the sign-in host in Host: %s', async (host) => {
    expect((await app.request('/api/auth/status', { headers: { Host: host } })).status).toBe(404)
    expect((await app.request(AUTHORIZE, { headers: { Host: host } })).status).toBe(400)
  })

  test('authorize does not exist on any other host, whatever X-Forwarded-Host claims', async () => {
    env.TRUST_PROXY = true
    const jwt = await sign(claimsFor(newEmail()))
    const res = await app.request(`https://tv.example.com${AUTHORIZE}?${authorizeQuery()}`, {
      headers: { 'X-Forwarded-Host': 'login.example.com', 'Cf-Access-Jwt-Assertion': jwt }
    })
    expect(res.status).toBe(404)
  })
})

describe('authorize', () => {
  test('redirects with a code that is stored only as a hash and expires within 90 seconds', async () => {
    const email = newEmail()
    const state = random32()
    const res = await authorize(authorizeQuery({ state }), await sign(claimsFor(email.toUpperCase())))
    expect(res.status).toBe(302)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('set-cookie')).toBeNull()
    const [, code = ''] =
      /^kototv:\/\/auth\/callback\?code=([\w-]{43})&state=([\w-]{43})$/.exec(res.headers.get('location') ?? '') ?? []
    expect(res.headers.get('location')).toBe(`kototv://auth/callback?code=${code}&state=${state}`)
    expect(ctx.keysFetched.every((url) => url === `https://${TEAM}/cdn-cgi/access/certs`)).toBe(true)

    const row = await prisma.accessAuthCode.findFirstOrThrow({ where: { email } })
    expect(row.codeHash).toBe(hashSecret(code))
    expect(JSON.stringify(row)).not.toContain(code)
    const ttl = row.expiresAt.getTime() - Date.now()
    expect(ttl).toBeGreaterThan(80_000)
    expect(ttl).toBeLessThanOrEqual(90_000)
    // Nothing is created before the app has proven that it started the sign-in.
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  test('a code never outlives the Access token', async () => {
    const email = newEmail()
    const exp = nowSec() + 20
    await authorized(email, { exp })
    expect((await prisma.accessAuthCode.findFirstOrThrow({ where: { email } })).expiresAt.getTime()).toBe(exp * 1000)
  })

  test.each([
    ['plain PKCE', { code_challenge_method: 'plain' }],
    ['a short challenge', { code_challenge: 'abc' }],
    ['a padded challenge', { code_challenge: `${'A'.repeat(43)}=` }],
    ['a non-canonical challenge', { code_challenge: `${'A'.repeat(42)}B` }],
    ['a short state', { state: 'x' }],
    ['another redirect', { redirect_uri: 'https://evil.example/' }],
    ['a redirect suffix', { redirect_uri: 'kototv://auth/callback?x=1' }]
  ])('rejects %s without redirecting', async (_name, overrides) => {
    const res = await authorize(authorizeQuery(overrides), await sign(claimsFor(newEmail())))
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
  })

  test('rejects missing and repeated parameters', async () => {
    const jwt = await sign(claimsFor(newEmail()))
    expect((await authorize('', jwt)).status).toBe(400)
    expect((await authorize(`${authorizeQuery()}&state=${random32()}`, jwt)).status).toBe(400)
  })

  test('rejects every token that is not a current identity token of this application', async () => {
    const email = newEmail()
    const without = (name: string) => Object.fromEntries(Object.entries(claimsFor(email)).filter(([k]) => k !== name))
    const tokens: Record<string, string | undefined> = {
      missing: undefined,
      garbage: 'not.a.jwt',
      unsigned: new UnsecuredJWT(claimsFor(email)).encode(),
      'foreign key': await sign(claimsFor(email), otherKey),
      HS256: await new SignJWT(claimsFor(email))
        .setProtectedHeader({ alg: 'HS256', kid: 'test-key' })
        .sign(randomBytes(32)),
      issuer: await sign(claimsFor(email, { iss: 'https://evil.cloudflareaccess.com' })),
      audience: await sign(claimsFor(email, { aud: ['cd'.repeat(32)] })),
      expired: await sign(claimsFor(email, { exp: nowSec() - 5 })),
      'issued in the future': await sign(claimsFor(email, { iat: nowSec() + 300 })),
      'org token': await sign(claimsFor(email, { type: 'org' })),
      'service token': await sign({ ...without('email'), sub: '', common_name: 'x.access' }),
      'service token with an email': await sign(claimsFor(email, { common_name: 'x.access' })),
      'empty sub': await sign(claimsFor(email, { sub: '' })),
      'invalid email': await sign(claimsFor('a@b.example, c@d.example'))
    }
    for (const claim of ['iss', 'aud', 'exp', 'iat', 'sub', 'type', 'email']) {
      tokens[`no ${claim}`] = await sign(without(claim))
    }
    const statuses: Record<string, number> = {}
    for (const [name, token] of Object.entries(tokens)) {
      resetRateLimitsForTests()
      statuses[name] = (await authorize(authorizeQuery(), token)).status
    }
    expect(statuses).toEqual(Object.fromEntries(Object.keys(tokens).map((name) => [name, 401])))
    expect(await prisma.accessAuthCode.count({ where: { email } })).toBe(0)
  })

  test('accepts the token only from the header Access sets', async () => {
    const jwt = await sign(claimsFor(newEmail()))
    const res = await app.request(`${LOGIN}${AUTHORIZE}?${authorizeQuery()}`, {
      headers: { Cookie: `CF_Authorization=${jwt}`, Authorization: `Bearer ${jwt}` }
    })
    expect(res.status).toBe(401)
  })

  test('answers 503, not 401, while the signing keys cannot be fetched', async () => {
    // A team domain no other test uses, so no cached keys apply.
    env.CF_ACCESS_TEAM_DOMAIN = 'kototv-down.cloudflareaccess.com'
    ctx.keysDown = true
    const jwt = await sign(claimsFor(newEmail(), { iss: 'https://kototv-down.cloudflareaccess.com' }))
    expect((await authorize(authorizeQuery(), jwt)).status).toBe(503)
    ctx.keysDown = false
    expect((await authorize(authorizeQuery(), jwt)).status).toBe(302)
  })

  test('caps the pending codes of one address', async () => {
    const email = newEmail()
    const first = await authorized(email)
    for (let i = 0; i < MAX_PENDING_ACCESS_CODES; i++) await authorized(email)
    expect(await prisma.accessAuthCode.count({ where: { email } })).toBe(MAX_PENDING_ACCESS_CODES)
    expect((await exchange(first)).status).toBe(401)
  })
})

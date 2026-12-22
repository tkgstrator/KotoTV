// DB-backed tests for email OTP self-signup (requires DATABASE_URL). Mail is captured by a fetch spy.
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { createAccessCode, exchangeAccessCode } from '@server/services/access-login-service'
import { hashSecret, issueSession } from '@server/services/auth-service'
import { prismaAuthStore, setAuthStoreForTests } from '@server/services/auth-store'
import { emailOtpDeliveriesSettled } from '@server/services/email-otp-service'
import {
  MAX_ACTIVE_CHALLENGES,
  MAX_ATTEMPTS_PER_CODE,
  MAX_FAILURES_PER_WINDOW,
  MAX_SENDS_PER_WINDOW,
  MAX_SIGNUP_SENDS_PER_WINDOW
} from '@server/services/email-otp-store'
import { purgeStaleSignIns } from '@server/services/sign-in-cleanup'

const PREFIX = 'test-otp-signup-'
const DOMAIN = 'otp-signup-test.example.com'
const DEVICE = { deviceName: 'iPhone', platform: 'iOS', clientName: 'KotoTV Apple' }
const DAY_MS = 24 * 60 * 60 * 1000
const original = {
  AUTH_MODE: env.AUTH_MODE,
  EMAIL_OTP_CF_ACCOUNT_ID: env.EMAIL_OTP_CF_ACCOUNT_ID,
  EMAIL_OTP_CF_API_TOKEN: env.EMAIL_OTP_CF_API_TOKEN,
  EMAIL_OTP_HMAC_KEY: env.EMAIL_OTP_HMAC_KEY,
  EMAIL_OTP_AUTO_PROVISION: env.EMAIL_OTP_AUTO_PROVISION
}

let mails: { to: string; code: string }[] = []
let adminToken = ''
const fetchSpy = spyOn(globalThis, 'fetch')

const newEmail = () => `${randomUUID()}@${DOMAIN}`
const ofTest = { email: { endsWith: `@${DOMAIN}` } }

async function cleanup() {
  await prisma.user.deleteMany({ where: { OR: [{ username: { startsWith: PREFIX } }, ofTest] } })
  await prisma.emailOtpSignup.deleteMany({ where: ofTest })
}

const call = (method: string, path: string, body: unknown, token?: string) =>
  app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  })
const verify = (challengeId: string, code: string) => call('POST', '/api/auth/email-otp/verify', { challengeId, code })
const patchUser = (id: string, body: unknown) => call('PATCH', `/api/users/${id}`, body, adminToken)
const createUser = (data: { email?: string; role?: 'admin' | 'member'; disabled?: boolean } = {}) =>
  prisma.user.create({
    data: { username: `${PREFIX}${randomUUID()}`, displayName: 'Family', passwordHash: 'unused', ...data }
  })
const activeSessions = (userId: string) => prisma.userSession.count({ where: { userId, revokedAt: null } })
const wrong = (code: string) => (code === '000000' ? '111111' : '000000')
/** Make every earlier request look `ms` older. */
async function age(email: string, ms: number) {
  for (const { id, createdAt } of await prisma.emailOtpSignup.findMany({ where: { email } })) {
    await prisma.emailOtpSignup.update({ where: { id }, data: { createdAt: new Date(createdAt.getTime() - ms) } })
  }
}

async function request(email: string) {
  const before = mails.length
  const res = await call('POST', '/api/auth/email-otp/request', { email, ...DEVICE })
  expect(res.status).toBe(202)
  const body = (await res.json()) as { challengeId: string }
  await emailOtpDeliveriesSettled()
  return { ...body, code: mails[before]?.code }
}

async function requestCode(email: string) {
  const { challengeId, code } = await request(email)
  if (!code) throw new Error('no mail was sent')
  return { challengeId, code }
}

const fillerRows = (count: number, email: () => string, attempts = 0, createdAt = new Date(Date.now() - 120_000)) =>
  prisma.emailOtpSignup.createMany({
    data: Array.from({ length: count }, () => ({
      challengeHash: randomBytes(16).toString('hex'),
      email: email(),
      codeHash: 'filler',
      attempts,
      ...DEVICE,
      expiresAt: createdAt,
      createdAt
    }))
  })

beforeEach(async () => {
  resetRateLimitsForTests()
  setAuthStoreForTests(null)
  Object.assign(env, {
    AUTH_MODE: 'required',
    EMAIL_OTP_CF_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
    EMAIL_OTP_CF_API_TOKEN: 'test-token-0123456789',
    EMAIL_OTP_HMAC_KEY: 'cd'.repeat(32),
    EMAIL_OTP_AUTO_PROVISION: true
  })
  mails = []
  fetchSpy.mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { to: string; text: string }
    mails.push({ to: body.to, code: /^\d{6}$/m.exec(body.text)?.[0] ?? '' })
    return Response.json({ success: true, result: { delivered: [body.to], queued: [] } })
  }) as unknown as typeof fetch)
  await cleanup()
  adminToken = (await issueSession({ user: await createUser({ role: 'admin' }), ...DEVICE })).token
})

afterAll(async () => {
  await emailOtpDeliveriesSettled()
  await cleanup()
  Object.assign(env, original)
  fetchSpy.mockRestore()
  setAuthStoreForTests(null)
})

describe('opt-in', () => {
  const advertised = async () =>
    ((await (await app.request('/api/auth/status')).json()) as { emailOtpAutoProvision: boolean }).emailOtpAutoProvision

  test('is advertised only while it is usable', async () => {
    expect(await advertised()).toBe(true)
    setAuthStoreForTests({ ...prismaAuthStore, countActiveAdmins: async () => 0 })
    expect(await advertised()).toBe(false)
    setAuthStoreForTests(null)
    env.AUTH_MODE = 'disabled'
    expect(await advertised()).toBe(false)
    Object.assign(env, { AUTH_MODE: 'required', EMAIL_OTP_AUTO_PROVISION: false })
    expect(await advertised()).toBe(false)
  })

  test('while off, unknown addresses get no mail and leave no row, and issued signup codes stop working', async () => {
    const [known, unknown] = [newEmail(), newEmail()]
    const issued = await requestCode(known)
    env.EMAIL_OTP_AUTO_PROVISION = false
    expect((await request(unknown)).code).toBeUndefined()
    expect(await prisma.emailOtpSignup.count({ where: { email: unknown } })).toBe(0)
    expect((await verify(issued.challengeId, issued.code)).status).toBe(401)
    expect(await prisma.user.count({ where: { email: known } })).toBe(0)
  })
})

describe('signup', () => {
  test('creates an ordinary member only after the code is verified', async () => {
    const email = newEmail()
    const { challengeId, code } = await requestCode(` ${email.toUpperCase()} `)
    expect(mails).toEqual([{ to: email, code }])
    expect(await prisma.user.count({ where: { email } })).toBe(0)
    const row = await prisma.emailOtpSignup.findFirstOrThrow({ where: { email } })
    expect(row.challengeHash).toBe(hashSecret(challengeId))
    expect(JSON.stringify(row)).not.toContain(challengeId)

    const res = await verify(challengeId, code)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(email.split('@')[0] ?? '')
    const body = JSON.parse(text) as { user: { id: string; role: string }; session: object }
    expect(body.user.role).toBe('member')
    expect(body.session).toMatchObject(DEVICE)
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, include: { emailOtpLimit: true } })
    expect(user.id).toBe(body.user.id)
    expect(await Bun.password.verify('password', user.passwordHash)).toBe(false)
    expect((await verify(challengeId, code)).status).toBe(401)

    // The new member continues with the counters of the address, so the cooldown still applies.
    expect(user.emailOtpLimit).toMatchObject({ sendCount: 1, failCount: 0 })
    expect((await request(email)).code).toBeUndefined()
    await prisma.emailOtpLimit.update({ where: { userId: user.id }, data: { lastSentAt: new Date(0) } })
    const next = await requestCode(email)
    expect((await verify(next.challengeId, next.code)).status).toBe(200)
    expect(await activeSessions(user.id)).toBe(2)
  })

  test('existing members sign in as before; disabled members and admins get nothing', async () => {
    const [member, disabled, admin] = [newEmail(), newEmail(), newEmail()]
    const user = await createUser({ email: member })
    await createUser({ email: disabled, disabled: true })
    await createUser({ email: admin, role: 'admin' })
    const { challengeId, code } = await requestCode(member)
    expect((await verify(challengeId, code)).status).toBe(200)
    expect(await activeSessions(user.id)).toBe(1)
    for (const email of [disabled, admin]) expect((await request(email)).code).toBeUndefined()
    expect(await prisma.emailOtpSignup.count({ where: ofTest })).toBe(0)
  })

  test('an account that became ineligible after the code was sent is refused', async () => {
    const email = newEmail()
    const { challengeId, code } = await requestCode(email)
    const user = await createUser({ email, disabled: true })
    expect((await verify(challengeId, code)).status).toBe(401)
    expect(await activeSessions(user.id)).toBe(0)
  })
})

describe('limits', () => {
  test('cooldown, active codes and sends are limited per address', async () => {
    const email = newEmail()
    const first = await requestCode(email)
    expect((await request(email)).code).toBeUndefined()
    for (let i = 1; i < MAX_SENDS_PER_WINDOW; i++) {
      resetRateLimitsForTests()
      await age(email, 61_000)
      await requestCode(email)
    }
    const active = await prisma.emailOtpSignup.count({ where: { email, expiresAt: { gt: new Date() } } })
    expect(active).toBe(MAX_ACTIVE_CHALLENGES)
    expect((await verify(first.challengeId, first.code)).status).toBe(401)
    resetRateLimitsForTests()
    await age(email, 61_000)
    expect((await request(email)).code).toBeUndefined()
    await age(email, DAY_MS)
    expect((await request(email)).code).toBeDefined()
  })

  test('failed guesses are limited per code and, across codes, per address', async () => {
    const email = newEmail()
    const { challengeId, code } = await requestCode(email)
    const results = await Promise.all(Array.from({ length: 12 }, () => verify(challengeId, wrong(code))))
    expect(results.every((r) => r.status === 401)).toBe(true)
    const { attempts } = await prisma.emailOtpSignup.findFirstOrThrow({ where: { email } })
    expect(attempts).toBe(MAX_ATTEMPTS_PER_CODE)
    expect((await verify(challengeId, code)).status).toBe(401)

    await age(email, 61_000)
    const next = await requestCode(email)
    await fillerRows(1, () => email, MAX_FAILURES_PER_WINDOW - MAX_ATTEMPTS_PER_CODE)
    expect((await verify(next.challengeId, next.code)).status).toBe(401)
    await age(email, 61_000)
    expect((await request(email)).code).toBeUndefined()
  })

  test('the server-wide limit stops signups but not members, also when racing', async () => {
    const member = newEmail()
    await createUser({ email: member })
    const used = await prisma.emailOtpSignup.count({ where: { createdAt: { gt: new Date(Date.now() - DAY_MS) } } })
    await fillerRows(MAX_SIGNUP_SENDS_PER_WINDOW - used - 1, newEmail)
    await Promise.all(Array.from({ length: 6 }, () => request(newEmail())))
    expect(mails).toHaveLength(1)
    expect((await request(member)).code).toBeDefined()
  })

  test('rows are purged once they no longer count', async () => {
    const [old, recent] = [newEmail(), newEmail()]
    await fillerRows(1, () => old, 0, new Date(Date.now() - DAY_MS - 1000))
    await fillerRows(1, () => recent)
    await purgeStaleSignIns()
    expect(await prisma.emailOtpSignup.findMany({ where: ofTest, select: { email: true } })).toEqual([
      { email: recent }
    ])
  })
})

describe('races', () => {
  test('concurrent requests for one address send one mail', async () => {
    const email = newEmail()
    await Promise.all(Array.from({ length: 8 }, () => request(email)))
    expect(mails).toHaveLength(1)
  })

  test('concurrent correct codes create one member and one session', async () => {
    const email = newEmail()
    const { challengeId, code } = await requestCode(email)
    const results = await Promise.all(Array.from({ length: 10 }, () => verify(challengeId, code)))
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    const user = await prisma.user.findUniqueOrThrow({ where: { email } })
    expect(await activeSessions(user.id)).toBe(1)
  })

  test('a signup racing the assignment of its address to a member has exactly one winner', async () => {
    for (let i = 0; i < 8; i++) {
      resetRateLimitsForTests()
      const email = newEmail()
      const member = await createUser()
      const { challengeId, code } = await requestCode(email)
      const [patched, verified] = await Promise.all([patchUser(member.id, { email }), verify(challengeId, code)])
      expect([
        [200, 401],
        [409, 200]
      ]).toContainEqual([patched.status, verified.status])
      expect(await activeSessions(member.id)).toBe(0)
    }
  })
})

test('assigning an address to a member invalidates its pending signup codes for good', async () => {
  const email = newEmail()
  const member = await createUser()
  const { challengeId, code } = await requestCode(email)
  expect((await patchUser(member.id, { email })).status).toBe(200)
  expect((await verify(challengeId, code)).status).toBe(401)
  expect((await patchUser(member.id, { email: null })).status).toBe(200)
  expect((await verify(challengeId, code)).status).toBe(401)
})

test('an account created through Access voids pending signup codes and keeps their usage', async () => {
  const email = newEmail()
  const signup = await requestCode(email)
  expect((await verify(signup.challengeId, wrong(signup.code))).status).toBe(401)

  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  const code = await createAccessCode({ email, codeChallenge, tokenExpiresAt: new Date(Date.now() + 60_000) })
  const created = await exchangeAccessCode({ code, codeVerifier, ...DEVICE })
  if (!created.ok) throw new Error(created.reason)
  const userId = created.user.id

  expect((await verify(signup.challengeId, signup.code)).status).toBe(401)
  expect(await activeSessions(userId)).toBe(1)
  const usage = () => prisma.emailOtpLimit.findUniqueOrThrow({ where: { userId } })
  expect(await usage()).toMatchObject({ sendCount: 1, failCount: 1 })

  // The cooldown of the signup mail still applies; afterwards the ordinary member code works.
  expect((await request(email)).code).toBeUndefined()
  await prisma.emailOtpLimit.update({ where: { userId }, data: { lastSentAt: new Date(Date.now() - 61_000) } })
  const member = await requestCode(email)
  const res = await verify(member.challengeId, member.code)
  expect(res.status).toBe(200)
  expect(((await res.json()) as { user: { id: string } }).user.id).toBe(userId)
  expect(await usage()).toMatchObject({ sendCount: 2, failCount: 1 })
})

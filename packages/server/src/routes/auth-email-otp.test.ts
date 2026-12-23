// DB-backed tests for email OTP sign-in (requires DATABASE_URL). Mail is captured by a fetch spy.
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { hashSecret, issueSession } from '@server/services/auth-service'
import { setAuthStoreForTests } from '@server/services/auth-store'
import { emailOtpDeliveriesSettled } from '@server/services/email-otp-service'
import { MAX_ACTIVE_CHALLENGES, MAX_FAILURES_PER_WINDOW, MAX_SENDS_PER_WINDOW } from '@server/services/email-otp-store'
import { streamManager } from '@server/services/stream-manager'

const PREFIX = 'test-email-otp-'
const DEVICE = { deviceName: 'iPhone', platform: 'iOS', clientName: 'KotoTV Apple' }
const OTP_ENV = {
  EMAIL_OTP_CF_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  EMAIL_OTP_CF_API_TOKEN: 'test-token-0123456789',
  EMAIL_OTP_HMAC_KEY: 'cd'.repeat(32)
}
const original = {
  AUTH_MODE: env.AUTH_MODE,
  EMAIL_OTP_CF_ACCOUNT_ID: env.EMAIL_OTP_CF_ACCOUNT_ID,
  EMAIL_OTP_CF_API_TOKEN: env.EMAIL_OTP_CF_API_TOKEN,
  EMAIL_OTP_HMAC_KEY: env.EMAIL_OTP_HMAC_KEY
}

let mails: { to: string; code: string }[] = []
let adminToken = ''
let adminId = ''
const fetchSpy = spyOn(globalThis, 'fetch')
const leaseSpy = spyOn(streamManager, 'revokeUserLeases')

const cleanup = () => prisma.user.deleteMany({ where: { username: { startsWith: PREFIX } } })

function call(method: string, path: string, body?: unknown, token?: string) {
  return app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
}

const createUser = (data: { email?: string; role?: 'admin' | 'member'; disabled?: boolean } = {}) =>
  prisma.user.create({
    data: { username: `${PREFIX}${randomUUID()}`, displayName: 'Family', passwordHash: 'unused', ...data }
  })

const newEmail = () => `${randomUUID()}@example.com`
const patchUser = (id: string, body: unknown) => call('PATCH', `/api/users/${id}`, body, adminToken)
const verify = (challengeId: string, code: string) => call('POST', '/api/auth/email-otp/verify', { challengeId, code })
const activeSessions = (userId: string) => prisma.userSession.count({ where: { userId, revokedAt: null } })
const wrong = (code: string) => (code === '000000' ? '111111' : '000000')
const skipCooldown = (userId: string) =>
  prisma.emailOtpLimit.update({ where: { userId }, data: { lastSentAt: new Date(Date.now() - 61_000) } })

async function request(email: string) {
  const before = mails.length
  const res = await call('POST', '/api/auth/email-otp/request', { email, ...DEVICE })
  expect(res.status).toBe(202)
  const body = (await res.json()) as { challengeId: string; expiresAt: string; resendAfterSeconds: number }
  await emailOtpDeliveriesSettled()
  return { ...body, code: mails[before]?.code }
}

async function requestCode(email: string) {
  const { challengeId, code } = await request(email)
  if (!code) throw new Error('no mail was sent')
  return { challengeId, code }
}

beforeEach(async () => {
  resetRateLimitsForTests()
  setAuthStoreForTests(null)
  Object.assign(env, OTP_ENV, { AUTH_MODE: 'required' })
  mails = []
  leaseSpy.mockClear()
  fetchSpy.mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { to: string; text: string }
    mails.push({ to: body.to, code: /^\d{6}$/m.exec(body.text)?.[0] ?? '' })
    return Response.json({
      success: true,
      errors: [],
      messages: [],
      result: { message_id: '<x@example.com>', delivered: [body.to], queued: [], permanent_bounces: [] }
    })
  }) as unknown as typeof fetch)
  await cleanup()
  const admin = await createUser({ role: 'admin' })
  adminId = admin.id
  adminToken = (await issueSession({ user: admin, ...DEVICE })).token
})

afterAll(async () => {
  await emailOtpDeliveriesSettled()
  await cleanup()
  Object.assign(env, original)
  fetchSpy.mockRestore()
  leaseSpy.mockRestore()
  setAuthStoreForTests(null)
})

describe('availability', () => {
  const enabled = async () =>
    ((await (await call('GET', '/api/auth/status')).json()) as { emailOtpEnabled: boolean }).emailOtpEnabled

  test('is reported in the status and gates both endpoints with 503', async () => {
    expect(await enabled()).toBe(true)
    for (const patch of [{ EMAIL_OTP_HMAC_KEY: undefined }, { AUTH_MODE: 'disabled' }]) {
      Object.assign(env, OTP_ENV, { AUTH_MODE: 'required' }, patch)
      expect(await enabled()).toBe(false)
      const res = await call('POST', '/api/auth/email-otp/request', { email: newEmail(), ...DEVICE })
      expect(res.status).toBe(503)
      expect((await verify('x'.repeat(43), '123456')).status).toBe(503)
    }
  })

  test('rate-limits both endpoints by client', async () => {
    const statuses = async (send: () => Response | Promise<Response>, n: number) =>
      (await Promise.all(Array.from({ length: n }, send))).map((r) => r.status)
    const requests = await statuses(
      () => call('POST', '/api/auth/email-otp/request', { email: newEmail(), ...DEVICE }),
      11
    )
    expect(requests.filter((s) => s === 429)).toHaveLength(1)
    const verifies = await statuses(() => verify('x'.repeat(43), '123456'), 21)
    expect(verifies.filter((s) => s === 429)).toHaveLength(1)
    expect(verifies.filter((s) => s === 401)).toHaveLength(20)
  })
})

describe('request', () => {
  test('mails the stored address and stores neither the code nor the challenge ID', async () => {
    const email = newEmail()
    const user = await createUser({ email })
    const { challengeId, code, resendAfterSeconds } = await request(` ${email.toUpperCase()} `)
    expect(mails).toEqual([{ to: email, code: code ?? '' }])
    expect(code).toMatch(/^\d{6}$/)
    expect(resendAfterSeconds).toBe(60)
    const row = await prisma.emailOtpChallenge.findFirstOrThrow({ where: { userId: user.id } })
    expect(row.challengeHash).toBe(hashSecret(challengeId))
    expect(JSON.stringify(row)).not.toContain(challengeId)
    expect(row.codeHash).not.toBe(hashSecret(code ?? ''))
  })

  test('answers identically but sends nothing for unknown, disabled, admin and cooling-down accounts', async () => {
    const [disabled, admin, member] = [newEmail(), newEmail(), newEmail()]
    await createUser({ email: disabled, disabled: true })
    // Not reachable through the API; checks the second line of defence.
    await createUser({ email: admin, role: 'admin' })
    await createUser({ email: member })
    const sent = await request(member)
    for (const email of [newEmail(), disabled, admin, member]) {
      const res = await request(email)
      expect(res.code).toBeUndefined()
      expect(Object.keys(res).sort()).toEqual(Object.keys(sent).sort())
      expect(res.challengeId).toHaveLength(sent.challengeId.length)
      expect((await verify(res.challengeId, '123456')).status).toBe(401)
    }
    expect(mails).toHaveLength(1)
  })

  test('caps sends per user and the number of active challenges', async () => {
    const email = newEmail()
    const user = await createUser({ email })
    const issued: { challengeId: string; code: string }[] = []
    for (let i = 0; i < MAX_SENDS_PER_WINDOW; i++) {
      resetRateLimitsForTests()
      issued.push(await requestCode(email))
      await skipCooldown(user.id)
    }
    expect(await prisma.emailOtpChallenge.count({ where: { userId: user.id } })).toBe(MAX_ACTIVE_CHALLENGES)
    resetRateLimitsForTests()
    expect((await request(email)).code).toBeUndefined()

    // A new window opens after 24 hours.
    await prisma.emailOtpLimit.update({
      where: { userId: user.id },
      data: { sendWindowStartedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) }
    })
    expect((await request(email)).code).toBeDefined()

    const oldest = issued[0]
    expect((await verify(oldest?.challengeId ?? '', oldest?.code ?? '')).status).toBe(401)
  })

  test('concurrent requests send one mail', async () => {
    const email = newEmail()
    await createUser({ email })
    await Promise.all(
      Array.from({ length: 8 }, () => call('POST', '/api/auth/email-otp/request', { email, ...DEVICE }))
    )
    await emailOtpDeliveriesSettled()
    expect(mails).toHaveLength(1)
  })
})

describe('verify', () => {
  test('returns the login response without the email, and consumes every challenge of the user', async () => {
    const email = newEmail()
    const user = await createUser({ email })
    const first = await requestCode(email)
    await skipCooldown(user.id)
    const second = await requestCode(email)

    const res = await verify(second.challengeId, `${second.code.slice(0, 3)} ${second.code.slice(3)}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toContain('kototv_session=')
    const text = await res.text()
    expect(text).not.toContain(email)
    const body = JSON.parse(text) as { token: string; user: { id: string }; session: Record<string, unknown> }
    expect(body.user.id).toBe(user.id)
    expect(body.session).toMatchObject({ ...DEVICE, isCurrent: true })

    const me = await call('GET', '/api/auth/me', undefined, body.token)
    expect(me.status).toBe(200)
    expect(await me.text()).not.toContain(email)
    for (const used of [first, second]) expect((await verify(used.challengeId, used.code)).status).toBe(401)
  })

  test('a code only works with its own challenge, and not after it expires', async () => {
    const [a, b] = [newEmail(), newEmail()]
    const userA = await createUser({ email: a })
    await createUser({ email: b })
    const [codeA, codeB] = [await requestCode(a), await requestCode(b)]
    if (codeA.code !== codeB.code) expect((await verify(codeA.challengeId, codeB.code)).status).toBe(401)
    await prisma.emailOtpChallenge.updateMany({ where: { userId: userA.id }, data: { expiresAt: new Date() } })
    expect((await verify(codeA.challengeId, codeA.code)).status).toBe(401)
    expect(await activeSessions(userA.id)).toBe(0)
  })

  test('concurrent correct codes create exactly one session', async () => {
    const email = newEmail()
    const user = await createUser({ email })
    const { challengeId, code } = await requestCode(email)
    const results = await Promise.all(Array.from({ length: 10 }, () => verify(challengeId, code)))
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    expect(results.filter((r) => r.status === 401)).toHaveLength(9)
    expect(await activeSessions(user.id)).toBe(1)
  })

  test('concurrent wrong codes persist at most 5 attempts and burn the code', async () => {
    const email = newEmail()
    const user = await createUser({ email })
    const { challengeId, code } = await requestCode(email)
    const results = await Promise.all(Array.from({ length: 12 }, () => verify(challengeId, wrong(code))))
    expect(results.every((r) => r.status === 401)).toBe(true)
    const row = await prisma.emailOtpChallenge.findFirstOrThrow({ where: { userId: user.id } })
    expect(row.attempts).toBe(5)
    expect((await prisma.emailOtpLimit.findUniqueOrThrow({ where: { userId: user.id } })).failCount).toBe(5)
    expect((await verify(challengeId, code)).status).toBe(401)
  })

  test('failed guesses add up across challenges until the user is blocked', async () => {
    const email = newEmail()
    const user = await createUser({ email })
    const { challengeId, code } = await requestCode(email)
    const setFailures = (failCount: number) =>
      prisma.emailOtpLimit.update({ where: { userId: user.id }, data: { failCount, failWindowStartedAt: new Date() } })
    await setFailures(MAX_FAILURES_PER_WINDOW - 1)
    expect((await verify(challengeId, wrong(code))).status).toBe(401)
    expect((await verify(challengeId, code)).status).toBe(401)
    await skipCooldown(user.id)
    expect((await request(email)).code).toBeUndefined()
    // Below the limit a correct code works and is not counted as a failure.
    await setFailures(MAX_FAILURES_PER_WINDOW - 1)
    expect((await verify(challengeId, code)).status).toBe(200)
    const limit = await prisma.emailOtpLimit.findUniqueOrThrow({ where: { userId: user.id } })
    expect(limit.failCount).toBe(MAX_FAILURES_PER_WINDOW - 1)
  })
})

describe('account changes', () => {
  test.each([
    ['email change', { email: 'changed@example.com' }],
    ['email removal', { email: null }],
    ['promotion', { role: 'admin' }],
    ['disabling', { disabled: true }],
    ['password reset', { password: 'new-password-123' }]
  ])('%s invalidates codes, sessions and stream leases', async (_name, patch) => {
    const email = newEmail()
    const user = await createUser({ email })
    await issueSession({ user, ...DEVICE })
    const { challengeId, code } = await requestCode(email)
    expect((await patchUser(user.id, patch)).status).toBe(200)
    expect(await activeSessions(user.id)).toBe(0)
    expect(leaseSpy).toHaveBeenCalledWith(user.id)
    // Reverting the change must not revive the old code.
    await prisma.user.update({ where: { id: user.id }, data: { email, role: 'member', disabled: false } })
    expect((await verify(challengeId, code)).status).toBe(401)
  })

  test('a sign-in racing an email change never leaves a live session', async () => {
    for (let i = 0; i < 10; i++) {
      resetRateLimitsForTests()
      const email = newEmail()
      const user = await createUser({ email })
      const { challengeId, code } = await requestCode(email)
      const [changed] = await Promise.all([patchUser(user.id, { email: newEmail() }), verify(challengeId, code)])
      expect(changed.status).toBe(200)
      expect(await activeSessions(user.id)).toBe(0)
    }
  })
})

describe('PATCH /api/users/:id email', () => {
  const emailOf = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).email

  test('sets a normalized email that only the admin user list returns', async () => {
    const user = await createUser()
    const email = newEmail()
    const res = await patchUser(user.id, { email: email.toUpperCase() })
    expect(res.status).toBe(200)
    expect(await res.json()).not.toHaveProperty('email')
    const list = (await (await call('GET', '/api/users', undefined, adminToken)).json()) as {
      users: { id: string; email: string | null }[]
    }
    expect(list.users.find((u) => u.id === user.id)?.email).toBe(email)
    expect(list.users.find((u) => u.id === adminId)?.email).toBeNull()
    const { token } = await issueSession({ user, ...DEVICE })
    expect(await (await call('GET', '/api/auth/status', undefined, token)).text()).not.toContain(email)
  })

  test('omitted or identical emails change nothing and keep sessions', async () => {
    const email = newEmail()
    const user = await createUser({ email })
    await issueSession({ user, ...DEVICE })
    for (const patch of [{ displayName: 'Renamed' }, { email: email.toUpperCase() }]) {
      expect((await patchUser(user.id, patch)).status).toBe(200)
    }
    expect(await emailOf(user.id)).toBe(email)
    expect(await activeSessions(user.id)).toBe(1)
    expect(leaseSpy).not.toHaveBeenCalled()
  })

  test('a disabled member can be cleared but not assigned an email', async () => {
    const user = await createUser({ email: newEmail(), disabled: true })
    expect((await patchUser(user.id, { email: newEmail() })).status).toBe(400)
    expect((await patchUser(user.id, { email: null })).status).toBe(200)
    expect(await emailOf(user.id)).toBeNull()
    expect(leaseSpy).toHaveBeenCalledWith(user.id)
  })

  test('admins cannot have an email, and a role-only promotion clears it', async () => {
    expect((await patchUser(adminId, { email: newEmail() })).status).toBe(400)
    const user = await createUser({ email: newEmail() })
    expect((await patchUser(user.id, { role: 'admin', email: newEmail() })).status).toBe(400)
    expect((await patchUser(user.id, { role: 'admin' })).status).toBe(200)
    expect(await emailOf(user.id)).toBeNull()
  })

  test('duplicates are rejected with 409, also when racing', async () => {
    const [a, b] = [await createUser(), await createUser()]
    const email = newEmail()
    const statuses = (await Promise.all([a, b].map((u) => patchUser(u.id, { email })))).map((r) => r.status)
    expect(statuses.sort()).toEqual([200, 409])
    expect((await patchUser(a.id, { email: 'not-an-email' })).status).toBe(400)
  })
})

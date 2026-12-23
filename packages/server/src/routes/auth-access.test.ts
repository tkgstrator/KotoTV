// DB-backed tests for the app half of the Cloudflare Access sign-in: POST /api/auth/access/exchange, its
// races and the invalidation of pending codes. The browser half is covered by auth-access-authorize.test.ts.
import { describe, expect, test } from 'bun:test'
import { app } from '@server/app'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import {
  activeSessions,
  authorized,
  createUser,
  ctx,
  DEVICE,
  exchange,
  newEmail,
  patchUser,
  random32,
  setupAccessTests
} from '@server/routes/auth-access.fixture'
import { verifyPassword } from '@server/services/auth-service'
import { purgeStaleSignIns } from '@server/services/sign-in-cleanup'

setupAccessTests()

describe('exchange', () => {
  test('creates an ordinary member with an unusable password on first sign-in, then reuses it', async () => {
    const email = newEmail()
    const res = await exchange(await authorized(email))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('set-cookie')).toBeNull()
    const text = await res.text()
    expect(text).not.toContain(email.split('@')[0] ?? '')
    const body = JSON.parse(text) as { token: string; user: { id: string; role: string }; session: object }
    expect(body.user.role).toBe('member')
    expect(body.session).toMatchObject({ ...DEVICE, isCurrent: true })
    const me = await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${body.token}` } })
    expect(me.status).toBe(200)

    const user = await prisma.user.findUniqueOrThrow({ where: { email } })
    expect(user).toMatchObject({ id: body.user.id, role: 'member', disabled: false })
    // Bun has to accept the hash as Argon2id: rejecting its format would be fast and reveal the account.
    expect(await Bun.password.verify('password', user.passwordHash)).toBe(false)
    expect(await verifyPassword('', user.passwordHash)).toBe(false)

    const again = await exchange(await authorized(email))
    expect(((await again.json()) as { user: { id: string } }).user.id).toBe(user.id)
    expect(await activeSessions(user.id)).toBe(2)
  })

  test('signs in the existing member of the address and never matches by name', async () => {
    const email = newEmail()
    const member = await createUser({ email })
    const lookalike = await createUser({ displayName: email })
    const res = await exchange(await authorized(email))
    expect(((await res.json()) as { user: { id: string } }).user.id).toBe(member.id)
    expect(await activeSessions(lookalike.id)).toBe(0)
  })

  test('refuses disabled members and admins', async () => {
    for (const data of [{ disabled: true }, { role: 'admin' as const }]) {
      const email = newEmail()
      const user = await createUser({ email, ...data })
      const grant = await authorized(email)
      expect((await exchange(grant)).status).toBe(403)
      expect((await exchange(grant)).status).toBe(401)
      expect(await activeSessions(user.id)).toBe(0)
    }
  })

  test('a wrong verifier burns the code', async () => {
    const email = newEmail()
    const grant = await authorized(email)
    expect((await exchange({ ...grant, codeVerifier: random32() })).status).toBe(401)
    expect((await exchange(grant)).status).toBe(401)
    expect(await prisma.user.count({ where: { email } })).toBe(0)
  })

  test('rejects expired codes and malformed input', async () => {
    const email = newEmail()
    const grant = await authorized(email)
    await prisma.accessAuthCode.updateMany({ where: { email }, data: { expiresAt: new Date() } })
    expect((await exchange(grant)).status).toBe(401)
    expect((await exchange({ code: 'short', codeVerifier: random32() })).status).toBe(400)
    expect((await exchange({ code: random32() })).status).toBe(400)
  })

  test('stale codes are purged', async () => {
    const [stale, fresh] = [newEmail(), newEmail()]
    await authorized(stale)
    await authorized(fresh)
    await prisma.accessAuthCode.updateMany({ where: { email: stale }, data: { expiresAt: new Date() } })
    await purgeStaleSignIns()
    expect(await prisma.accessAuthCode.count({ where: { email: stale } })).toBe(0)
    expect(await prisma.accessAuthCode.count({ where: { email: fresh } })).toBe(1)
  })
})

describe('races', () => {
  test('concurrent exchanges of one code create one session', async () => {
    const email = newEmail()
    const grant = await authorized(email)
    const results = await Promise.all(Array.from({ length: 10 }, () => exchange(grant)))
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    expect(results.filter((r) => r.status === 401)).toHaveLength(9)
    const user = await prisma.user.findUniqueOrThrow({ where: { email } })
    expect(await activeSessions(user.id)).toBe(1)
  })

  test('two devices signing up at once share one account', async () => {
    for (let i = 0; i < 5; i++) {
      resetRateLimitsForTests()
      const email = newEmail()
      const grants = [await authorized(email), await authorized(email)]
      const results = await Promise.all(grants.map(exchange))
      expect(results.map((r) => r.status)).toEqual([200, 200])
      const user = await prisma.user.findUniqueOrThrow({ where: { email } })
      expect(await activeSessions(user.id)).toBe(2)
    }
  })

  test('a signup racing the assignment of its address to a member has exactly one winner', async () => {
    for (let i = 0; i < 10; i++) {
      resetRateLimitsForTests()
      const email = newEmail()
      const member = await createUser({})
      const grant = await authorized(email)
      const [patched, exchanged] = await Promise.all([patchUser(member.id, { email }), exchange(grant)])
      expect([
        [200, 401],
        [409, 200]
      ]).toContainEqual([patched.status, exchanged.status])
      const owner = await prisma.user.findUniqueOrThrow({ where: { email } })
      expect(owner.id === member.id).toBe(patched.status === 200)
      expect(await activeSessions(member.id)).toBe(0)
    }
  })

  test('a sign-in racing the disabling of its member never leaves a live session', async () => {
    for (let i = 0; i < 10; i++) {
      resetRateLimitsForTests()
      const email = newEmail()
      const member = await createUser({ email })
      const grant = await authorized(email)
      const [patched] = await Promise.all([patchUser(member.id, { disabled: true }), exchange(grant)])
      expect(patched.status).toBe(200)
      expect(await activeSessions(member.id)).toBe(0)
    }
  })
})

test('changing an email invalidates the pending codes of the old and the new address', async () => {
  const [before, after] = [newEmail(), newEmail()]
  const member = await createUser({ email: before })
  const grants = [await authorized(before), await authorized(after)]
  expect((await patchUser(member.id, { email: after })).status).toBe(200)
  for (const grant of grants) expect((await exchange(grant)).status).toBe(401)

  const last = await authorized(after)
  const res = await app.request(`/api/users/${member.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${ctx.adminToken}` }
  })
  expect(res.status).toBe(204)
  expect((await exchange(last)).status).toBe(401)
})

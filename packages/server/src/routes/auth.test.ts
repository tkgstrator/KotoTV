import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { app } from '@server/app'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { issueSession } from '@server/services/auth-service'
import {
  type AuthStore,
  planUserUpdate,
  type QuickConnectRecord,
  setAuthStoreForTests,
  type UserRecord,
  type UserSessionRecord
} from '@server/services/auth-store'
import { streamManager } from '@server/services/stream-manager'

export function createInMemoryAuthStore(): AuthStore {
  const users = new Map<string, UserRecord>()
  const sessions = new Map<string, UserSessionRecord>()
  const quickConnects = new Map<string, QuickConnectRecord>()

  return {
    async countUsers() {
      return users.size
    },
    async countActiveAdmins() {
      let count = 0
      for (const u of users.values()) {
        if (u.role === 'admin' && !u.disabled) count++
      }
      return count
    },
    async findUserById(id) {
      return users.get(id) ?? null
    },
    async findUserByUsername(username) {
      for (const u of users.values()) {
        if (u.username === username) return u
      }
      return null
    },
    async listUsers() {
      return [...users.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    },
    async createInitialAdmin(input) {
      if (users.size > 0) return null
      const now = new Date()
      const row: UserRecord = {
        id: randomUUID(),
        username: input.username,
        displayName: input.displayName,
        passwordHash: input.passwordHash,
        email: null,
        role: 'admin',
        disabled: false,
        createdAt: now,
        updatedAt: now
      }
      users.set(row.id, row)
      return row
    },
    async createUser(input) {
      const now = new Date()
      const row: UserRecord = {
        id: randomUUID(),
        username: input.username,
        displayName: input.displayName,
        passwordHash: input.passwordHash,
        email: null,
        role: input.role,
        disabled: false,
        createdAt: now,
        updatedAt: now
      }
      users.set(row.id, row)
      return row
    },
    async updateUserAtomic(id, patch) {
      const existing = users.get(id)
      if (!existing) return { ok: false, reason: 'not_found' }
      const demotingOrDisablingAdmin =
        existing.role === 'admin' && !existing.disabled && (patch.role === 'member' || patch.disabled === true)
      if (demotingOrDisablingAdmin) {
        let activeAdmins = 0
        for (const u of users.values()) {
          if (u.role === 'admin' && !u.disabled) activeAdmins++
        }
        if (activeAdmins <= 1) return { ok: false, reason: 'last_admin' }
      }
      const plan = planUserUpdate(existing, patch)
      if (!plan) return { ok: false, reason: 'email_not_allowed' }
      if (plan.data.email && [...users.values()].some((u) => u.id !== id && u.email === plan.data.email)) {
        return { ok: false, reason: 'email_taken' }
      }
      const updated: UserRecord = { ...existing, ...plan.data, updatedAt: new Date() }
      users.set(id, updated)
      if (plan.revokeAccess) {
        for (const [sid, s] of sessions) {
          if (s.userId === id && s.revokedAt === null) sessions.set(sid, { ...s, revokedAt: new Date() })
        }
      }
      return { ok: true, value: updated, accessRevoked: plan.revokeAccess }
    },
    async deleteUserAtomic(id) {
      const existing = users.get(id)
      if (!existing) return { ok: false, reason: 'not_found' }
      if (existing.role === 'admin' && !existing.disabled) {
        let activeAdmins = 0
        for (const u of users.values()) {
          if (u.role === 'admin' && !u.disabled) activeAdmins++
        }
        if (activeAdmins <= 1) return { ok: false, reason: 'last_admin' }
      }
      users.delete(id)
      for (const [sid, s] of sessions) {
        if (s.userId === id) sessions.delete(sid)
      }
      return { ok: true, value: undefined }
    },

    async createSession(input) {
      const now = new Date()
      const row: UserSessionRecord = {
        id: randomUUID(),
        userId: input.userId,
        tokenHash: input.tokenHash,
        deviceName: input.deviceName,
        platform: input.platform,
        clientName: input.clientName,
        lastUsedAt: now,
        expiresAt: input.expiresAt,
        revokedAt: null,
        createdAt: now
      }
      sessions.set(row.id, row)
      return row
    },
    async findActiveSessionByTokenHash(tokenHash) {
      for (const s of sessions.values()) {
        if (s.tokenHash === tokenHash && s.revokedAt === null) {
          const user = users.get(s.userId)
          if (!user) return null
          return { ...s, user }
        }
      }
      return null
    },
    async touchSession(id, now) {
      const existing = sessions.get(id)
      if (existing) sessions.set(id, { ...existing, lastUsedAt: now })
    },
    async listSessionsByUser(userId) {
      const now = new Date()
      return [...sessions.values()].filter((s) => s.userId === userId && s.revokedAt === null && s.expiresAt > now)
    },
    async findSessionById(id) {
      return sessions.get(id) ?? null
    },
    async revokeSession(id, now) {
      const existing = sessions.get(id)
      if (existing) sessions.set(id, { ...existing, revokedAt: now })
    },

    async countPendingQuickConnects(now) {
      let count = 0
      for (const q of quickConnects.values()) {
        if (q.status === 'pending' && q.expiresAt > now) count++
      }
      return count
    },
    async createQuickConnect(input) {
      const row: QuickConnectRecord = {
        id: randomUUID(),
        secretHash: input.secretHash,
        code: input.code,
        deviceName: input.deviceName,
        platform: input.platform,
        clientName: input.clientName,
        status: 'pending',
        userId: null,
        expiresAt: input.expiresAt,
        authorizedAt: null,
        consumedAt: null,
        createdAt: new Date()
      }
      quickConnects.set(row.id, row)
      return row
    },
    async findQuickConnectBySecretHash(secretHash) {
      for (const q of quickConnects.values()) {
        if (q.secretHash === secretHash) return q
      }
      return null
    },
    async findQuickConnectByCode(code) {
      for (const q of quickConnects.values()) {
        if (q.code === code) return q
      }
      return null
    },
    async updateQuickConnect(id, patch) {
      const existing = quickConnects.get(id)
      if (!existing) throw new Error('quick connect not found')
      const updated = { ...existing, ...patch }
      quickConnects.set(id, updated)
      return updated
    },
    async authorizeQuickConnectAtomic({ code, userId, now }) {
      for (const [id, q] of quickConnects) {
        if (q.code === code) {
          if (q.expiresAt <= now) {
            if (q.status === 'pending') {
              quickConnects.set(id, { ...q, status: 'expired' })
            }
            return { ok: false, reason: 'expired', status: 'expired' }
          }
          if (q.status !== 'pending') {
            return { ok: false, reason: 'already_handled', status: q.status }
          }
          const updated: QuickConnectRecord = { ...q, status: 'authorized', userId, authorizedAt: now }
          quickConnects.set(id, updated)
          return { ok: true, record: updated }
        }
      }
      return { ok: false, reason: 'not_found' }
    },
    async consumeQuickConnectAtomic({ secretHash, now }) {
      for (const [id, q] of quickConnects) {
        if (q.secretHash === secretHash) {
          if (q.expiresAt <= now) {
            if (q.status === 'pending') {
              quickConnects.set(id, { ...q, status: 'expired' })
            }
            return { ok: false, reason: 'expired', status: 'expired' }
          }
          if (q.status === 'pending') {
            return { ok: false, reason: 'pending', status: 'pending' }
          }
          if (q.status !== 'authorized') {
            return { ok: false, reason: 'already_handled', status: q.status }
          }
          const updated: QuickConnectRecord = { ...q, status: 'consumed', consumedAt: now }
          quickConnects.set(id, updated)
          return { ok: true, record: updated }
        }
      }
      return { ok: false, reason: 'not_found' }
    },
    async purgeExpiredQuickConnects(now) {
      const cutoff = new Date(now.getTime() - 30 * 60 * 1000)
      for (const [id, q] of quickConnects) {
        if (q.expiresAt < cutoff) quickConnects.delete(id)
      }
    }
  }
}

describe('/api/auth and /api/users', () => {
  beforeEach(() => {
    resetRateLimitsForTests()
    setAuthStoreForTests(createInMemoryAuthStore())
  })

  afterAll(() => {
    setAuthStoreForTests(null)
  })

  async function setupAdmin() {
    const res = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        displayName: '管理者',
        password: 'super-secret-password',
        deviceName: 'MacBook Pro',
        platform: 'web',
        clientName: 'KotoTV Web'
      })
    })
    expect(res.status).toBe(201)
    return (await res.json()) as { token: string; user: { id: string; username: string; role: string } }
  }

  test('initial setup lockdown returns 503 SETUP_REQUIRED until admin is created, then enforces auth', async () => {
    const initial = await app.request('/api/auth/status')
    expect(initial.status).toBe(200)
    expect(await initial.json()).toMatchObject({
      authEnabled: false,
      needsSetup: true,
      quickConnectEnabled: false,
      authenticated: false,
      user: null
    })

    // Non-setup endpoints must return 503 SETUP_REQUIRED while zero users exist
    const lockedRes = await app.request('/api/channels')
    expect(lockedRes.status).toBe(503)
    expect(await lockedRes.json()).toMatchObject({
      error: { code: 'SETUP_REQUIRED' }
    })

    const { token } = await setupAdmin()

    // Second setup attempt must fail
    const duplicate = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin2',
        displayName: 'Second',
        password: 'another-password-123'
      })
    })
    expect(duplicate.status).toBe(409)

    // Unauthenticated protected endpoints must return 401
    const unauth = await app.request('/api/users')
    expect(unauth.status).toBe(401)

    // Public logout must succeed even without auth
    const publicLogout = await app.request('/api/auth/logout', { method: 'POST' })
    expect(publicLogout.status).toBe(204)

    // Authenticated status reports authenticated=true
    const statusAfter = await app.request('/api/auth/status', {
      headers: { Authorization: `Bearer ${token}` }
    })
    expect(await statusAfter.json()).toMatchObject({
      authEnabled: true,
      needsSetup: false,
      quickConnectEnabled: true,
      authenticated: true
    })
  })

  test('Quick Connect end-to-end flow uses POST /status, issues Bearer token, and prevents replay', async () => {
    const { token: adminToken } = await setupAdmin()

    // 1. Apple TV initiates Quick Connect
    const initRes = await app.request('/api/auth/quick-connect/initiate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceName: 'Living Room Apple TV',
        platform: 'tvOS',
        clientName: 'KotoTV Apple'
      })
    })
    expect(initRes.status).toBe(201)
    const initiated = (await initRes.json()) as { secret: string; code: string; expiresAt: string }
    expect(initiated.code).toMatch(/^\d{6}$/)

    // 2. Status is polled via POST JSON body (never query string) and premature exchange fails with 409
    const pendingRes = await app.request('/api/auth/quick-connect/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: initiated.secret })
    })
    expect(pendingRes.status).toBe(200)
    expect((await pendingRes.json()).status).toBe('pending')

    const prematureRes = await app.request('/api/auth/quick-connect/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: initiated.secret })
    })
    expect(prematureRes.status).toBe(409)

    // 3. Authenticated user authorizes code (allowing formatted spacing like "123 456")
    const formattedCode = `${initiated.code.slice(0, 3)} ${initiated.code.slice(3)}`
    const authzRes = await app.request('/api/auth/quick-connect/authorize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ code: formattedCode })
    })
    expect(authzRes.status).toBe(200)
    expect(await authzRes.json()).toMatchObject({
      authorized: true,
      deviceName: 'Living Room Apple TV',
      platform: 'tvOS'
    })

    // 4. Apple TV polls status -> authorized, then exchanges secret for Bearer token
    const authorizedRes = await app.request('/api/auth/quick-connect/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: initiated.secret })
    })
    expect((await authorizedRes.json()).status).toBe('authorized')

    const exchangeRes = await app.request('/api/auth/quick-connect/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: initiated.secret })
    })
    expect(exchangeRes.status).toBe(200)
    const exchanged = (await exchangeRes.json()) as {
      token: string
      user: { username: string }
      session: { id: string; deviceName: string }
    }
    expect(exchanged.user.username).toBe('admin')
    expect(exchanged.session.deviceName).toBe('Living Room Apple TV')

    // 5. Replaying exchange must fail with 409 (already consumed)
    const replayRes = await app.request('/api/auth/quick-connect/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: initiated.secret })
    })
    expect(replayRes.status).toBe(409)

    // 6. New Apple TV token accesses /api/auth/me and can be revoked from session list
    const meRes = await app.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${exchanged.token}` }
    })
    expect(meRes.status).toBe(200)

    const revokeRes = await app.request(`/api/auth/sessions/${exchanged.session.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    })
    expect(revokeRes.status).toBe(204)

    const revokedMe = await app.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${exchanged.token}` }
    })
    expect(revokedMe.status).toBe(401)
  })

  test('admin manages members, enforces RBAC, revokes sessions on password change, and blocks cookie CSRF', async () => {
    const { token: adminToken, user: adminUser } = await setupAdmin()

    // Admin creates a member
    const createRes = await app.request('/api/users', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({
        username: 'family1',
        displayName: '家族メンバー',
        password: 'member-password-123',
        role: 'member'
      })
    })
    expect(createRes.status).toBe(201)
    const member = (await createRes.json()) as { id: string; role: string }
    expect(member.role).toBe('member')

    // Member logs in
    const loginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'family1',
        password: 'member-password-123',
        deviceName: 'iPad Air',
        platform: 'iPadOS',
        clientName: 'KotoTV Apple'
      })
    })
    expect(loginRes.status).toBe(200)
    const { token: memberToken } = (await loginRes.json()) as { token: string }

    // Member cannot access admin-only /api/users or /api/health
    const forbiddenUsers = await app.request('/api/users', {
      headers: { Authorization: `Bearer ${memberToken}` }
    })
    expect(forbiddenUsers.status).toBe(403)

    const forbiddenHealth = await app.request('/api/health', {
      headers: { Authorization: `Bearer ${memberToken}` }
    })
    expect(forbiddenHealth.status).toBe(403)

    // Cross-origin Cookie state-changing request must be rejected with 403
    const csrfRes = await app.request('/api/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: `kototv_session=${memberToken}`,
        Origin: 'https://evil.example'
      }
    })
    expect(csrfRes.status).toBe(403)

    // Changing password revokes all active sessions for that user
    const pwChangeRes = await app.request(`/api/users/${member.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ password: 'new-member-password-456' })
    })
    expect(pwChangeRes.status).toBe(200)

    const afterPwChange = await app.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${memberToken}` }
    })
    expect(afterPwChange.status).toBe(401)

    // Cannot demote the last active admin
    const demoteRes = await app.request(`/api/users/${adminUser.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ role: 'member' })
    })
    expect(demoteRes.status).toBe(400)

    // Admin can delete member
    const deleteRes = await app.request(`/api/users/${member.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    })
    expect(deleteRes.status).toBe(204)
  })

  test('authenticated user can change own password, revoking old sessions and issuing a fresh token', async () => {
    const { token: initialToken } = await setupAdmin()

    // Wrong current password must return 401
    const badRes = await app.request('/api/auth/password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${initialToken}`
      },
      body: JSON.stringify({
        currentPassword: 'wrong-password',
        newPassword: 'brand-new-password-789'
      })
    })
    expect(badRes.status).toBe(401)

    // Correct current password rotates token and invalidates old token
    const okRes = await app.request('/api/auth/password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${initialToken}`
      },
      body: JSON.stringify({
        currentPassword: 'super-secret-password',
        newPassword: 'brand-new-password-789'
      })
    })
    expect(okRes.status).toBe(200)
    const rotated = (await okRes.json()) as { token: string }
    expect(rotated.token).not.toBe(initialToken)

    const oldMe = await app.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${initialToken}` }
    })
    expect(oldMe.status).toBe(401)

    const newMe = await app.request('/api/auth/me', {
      headers: { Authorization: `Bearer ${rotated.token}` }
    })
    expect(newMe.status).toBe(200)
  })

  test('a sign-in right after the password update survives, while old sessions and stream leases are revoked', async () => {
    const store = createInMemoryAuthStore()
    setAuthStoreForTests(store)
    const { token: oldToken, user } = await setupAdmin()

    // Sign in from another device between the update and the rest of the handler.
    let concurrentToken = ''
    const update = store.updateUserAtomic
    store.updateUserAtomic = async (id, patch) => {
      const result = await update(id, patch)
      if (result.ok) {
        const device = { deviceName: 'iPad', platform: 'iPadOS', clientName: 'KotoTV Apple' }
        concurrentToken = (await issueSession({ user: result.value, ...device })).token
      }
      return result
    }
    const leaseSpy = spyOn(streamManager, 'revokeUserLeases')
    try {
      const res = await app.request('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oldToken}` },
        body: JSON.stringify({ currentPassword: 'super-secret-password', newPassword: 'brand-new-password-789' })
      })
      expect(res.status).toBe(200)
      expect(leaseSpy).toHaveBeenCalledWith(user.id)
    } finally {
      leaseSpy.mockRestore()
    }

    const meStatus = async (token: string) =>
      (await app.request('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } })).status
    expect(await meStatus(oldToken)).toBe(401)
    expect(await meStatus(concurrentToken)).toBe(200)
  })
})

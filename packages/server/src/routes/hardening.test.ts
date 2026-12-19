import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { app } from '@server/app'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { createInMemoryAuthStore } from '@server/routes/auth.test'
import { setAuthStoreForTests } from '@server/services/auth-store'

describe('backend hardening route invariants', () => {
  let adminToken = ''
  let memberToken = ''

  beforeEach(async () => {
    resetRateLimitsForTests()
    setAuthStoreForTests(createInMemoryAuthStore())

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        displayName: 'Admin',
        password: 'admin-password-123'
      })
    })
    adminToken = ((await setupRes.json()) as { token: string }).token

    await app.request('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        username: 'member1',
        displayName: 'Member',
        password: 'member-password-123',
        role: 'member'
      })
    })

    const loginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'member1',
        password: 'member-password-123'
      })
    })
    memberToken = ((await loginRes.json()) as { token: string }).token
  })

  afterAll(() => {
    setAuthStoreForTests(null)
  })

  test('GET /api/recordings/events is not shadowed by /:id and returns text/event-stream', async () => {
    const controller = new AbortController()
    const res = await app.request('/api/recordings/events', {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: controller.signal
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    controller.abort()
  })

  test('POST /api/streams/live/:channelId rejects non-numeric channelId (prevents path/query injection)', async () => {
    const res = await app.request('/api/streams/live/1024%3Ffoo=bar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ codec: 'avc', quality: 'mid' })
    })
    expect(res.status).toBe(400)
  })

  test('POST /api/encode-profiles/benchmark rejects vp9 codec and blocks member role', async () => {
    const memberRes = await app.request('/api/encode-profiles/benchmark', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ codec: 'avc', hwAccel: 'cpu' })
    })
    expect(memberRes.status).toBe(403)

    const vp9Res = await app.request('/api/encode-profiles/benchmark', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ codec: 'vp9', hwAccel: 'cpu' })
    })
    expect(vp9Res.status).toBe(400)
  })

  test('POST /api/recording-rules blocks member role with 403', async () => {
    const res = await app.request('/api/recording-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        name: 'Member Attempt',
        enabled: true,
        keyword: 'アニメ',
        keywordMode: 'literal',
        keywordTarget: 'title',
        channelIds: [],
        genres: [],
        dayOfWeek: [],
        priority: 0
      })
    })
    expect(res.status).toBe(403)
  })

  test('unknown /api/* path returns explicit JSON 404', async () => {
    const res = await app.request('/api/does-not-exist', {
      headers: { Authorization: `Bearer ${adminToken}` }
    })
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
  })
})

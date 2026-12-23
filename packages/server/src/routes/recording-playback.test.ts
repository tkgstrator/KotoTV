// DB-backed tests for playback resume & watch history (routes + service). The route is mounted on a
// minimal app (auth middleware + error mapper) so these tests do not depend on Step 2 wiring.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { type AuthVariables, authMiddleware } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { createInMemoryAuthStore } from '@server/routes/auth.test'
import { PRIVATE_NO_STORE, recordingPlaybackRoute } from '@server/routes/recording-playback'
import { setAuthStoreForTests } from '@server/services/auth-store'
import {
  ANONYMOUS_SCOPE_KEY,
  isForeignKeyViolation,
  loadPlaybackMap,
  upsertRecordingPlayback
} from '@server/services/recording-playback'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

const PREFIX = '__test_playback__'
const originalAuthMode = env.AUTH_MODE
let admin = { token: '', id: '' }
let member = { token: '', id: '' }

const app = new Hono<{ Variables: AuthVariables }>()
  .use('/api/*', authMiddleware)
  .onError((err, c) =>
    err instanceof HTTPException ? c.json({ error: { message: err.message } }, err.status) : c.json({}, 500)
  )
  .route('/api/recordings', recordingPlaybackRoute)

type Body = { positionSec: number; durationSec?: number | null; completed?: boolean; clientUpdatedAtMs?: number }
type PlaybackJson = { recordingId: string; positionSec: number; durationSec: number | null; completed: boolean }

function req(token: string | null, method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  return app.request(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
}
const patch = (token: string | null, id: string, body: Body) =>
  req(token, 'PATCH', `/api/recordings/${id}/playback`, body)
const patchJson = async (token: string | null, id: string, body: Body) =>
  (await (await patch(token, id, body)).json()) as PlaybackJson

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
}

async function recording(
  status: 'completed' | 'recording' | 'failed' = 'completed',
  durationSec: number | null = 1000
) {
  const s = await prisma.recordingSchedule.create({
    data: {
      channelId: '9992001',
      programId: `${PREFIX}${randomUUID()}`,
      title: `${PREFIX}sched`,
      startAt: new Date(Date.now() - 3_600_000),
      endAt: new Date(Date.now() + 3_600_000),
      status: status === 'failed' ? 'failed' : status
    }
  })
  return prisma.recording.create({
    data: {
      scheduleId: s.id,
      channelId: '9992001',
      title: `${PREFIX}rec`,
      startedAt: new Date(Date.now() - 3_600_000),
      status,
      durationSec
    }
  })
}

async function login(username: string, password: string) {
  const res = await req(null, 'POST', '/api/auth/login', { username, password })
  return ((await res.json()) as { token: string }).token
}

describe('recording playback routes', () => {
  beforeAll(async () => {
    env.AUTH_MODE = 'auto'
    // Minimal auth routes for setup / login on the in-memory store.
    const { default: authRoute } = await import('@server/routes/auth')
    const { default: usersRoute } = await import('@server/routes/users')
    app.route('/api/auth', authRoute).route('/api/users', usersRoute)
  })

  beforeEach(async () => {
    env.AUTH_MODE = 'auto'
    resetRateLimitsForTests()
    setAuthStoreForTests(createInMemoryAuthStore())
    await cleanup()
    const setup = await req(null, 'POST', '/api/auth/setup', {
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123'
    })
    const a = (await setup.json()) as { token: string; user: { id: string } }
    admin = { token: a.token, id: a.user.id }
    const created = await req(admin.token, 'POST', '/api/users', {
      username: 'm1',
      displayName: 'M',
      password: 'member-password-123',
      role: 'member'
    })
    member = { id: ((await created.json()) as { id: string }).id, token: await login('m1', 'member-password-123') }
    // Mirror in-memory users into the DB so recording_playbacks.user_id foreign keys resolve.
    for (const id of [admin.id, member.id]) {
      await prisma.user.upsert({
        where: { id },
        update: {},
        create: { id, username: `${PREFIX}${id}`, displayName: 'x', passwordHash: 'x' }
      })
    }
  })

  afterAll(async () => {
    await cleanup()
    await prisma.recordingPlayback.deleteMany({ where: { scopeKey: ANONYMOUS_SCOPE_KEY } })
    await prisma.user.deleteMany({ where: { username: { startsWith: PREFIX } } })
    setAuthStoreForTests(null)
    env.AUTH_MODE = originalAuthMode
  })

  test('unauthenticated requests are rejected when auth is enforced', async () => {
    const r = await recording()
    expect((await patch(null, r.id, { positionSec: 1 })).status).toBe(401)
    env.AUTH_MODE = 'required'
    expect((await req(null, 'GET', '/api/recordings/history')).status).toBe(401)
  })

  test('completed recording: clamps to authoritative duration and auto-completes at 95%', async () => {
    const r = await recording('completed', 1000)
    const res = await patch(admin.token, r.id, { positionSec: 940, durationSec: 5000 })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe(PRIVATE_NO_STORE)
    expect(await res.json()).toMatchObject({ recordingId: r.id, positionSec: 940, durationSec: 1000, completed: false })
    expect(await patchJson(admin.token, r.id, { positionSec: 99_999 })).toMatchObject({
      positionSec: 1000,
      completed: true
    })
    // Explicit `completed` wins over the 95% rule.
    expect(await patchJson(admin.token, r.id, { positionSec: 999, completed: false })).toMatchObject({
      completed: false
    })
  })

  test('zero duration is normalized to null and the client duration is used instead', async () => {
    const r = await recording('completed', 0)
    expect(await patchJson(admin.token, r.id, { positionSec: 10 })).toMatchObject({
      durationSec: null,
      completed: false
    })
    expect(await patchJson(admin.token, r.id, { positionSec: 96, durationSec: 100 })).toMatchObject({
      durationSec: 100,
      completed: true
    })
  })

  test('in-progress recording: never clamps to the client duration and never auto-completes', async () => {
    const r = await recording('recording', null)
    const body = await patchJson(admin.token, r.id, { positionSec: 500, durationSec: 100, completed: true })
    expect(body).toMatchObject({ positionSec: 500, durationSec: null, completed: false })
  })

  test('404 for a missing recording, 409 for a failed one, 400 for invalid input', async () => {
    expect((await patch(admin.token, randomUUID(), { positionSec: 1 })).status).toBe(404)
    const failed = await recording('failed')
    const res = await patch(admin.token, failed.id, { positionSec: 1 })
    expect(res.status).toBe(409)
    expect(res.headers.get('cache-control')).toBe(PRIVATE_NO_STORE)
    expect((await patch(admin.token, 'not-a-uuid', { positionSec: 1 })).status).toBe(400)
    const r = await recording()
    expect((await patch(admin.token, r.id, { positionSec: -1 })).status).toBe(400)
    expect((await req(admin.token, 'GET', '/api/recordings/history?limit=0')).status).toBe(400)
  })

  test('clientUpdatedAtMs guards against out-of-order updates', async () => {
    const r = await recording()
    await patch(admin.token, r.id, { positionSec: 50, clientUpdatedAtMs: 2000 })
    expect(await patchJson(admin.token, r.id, { positionSec: 10, clientUpdatedAtMs: 1000 })).toMatchObject({
      positionSec: 50
    })
    expect(await patchJson(admin.token, r.id, { positionSec: 60, clientUpdatedAtMs: 2000 })).toMatchObject({
      positionSec: 60
    })
    // Without a client clock the update is unconditional and clears the stored clock.
    expect(await patchJson(admin.token, r.id, { positionSec: 20 })).toMatchObject({ positionSec: 20 })
    expect(await patchJson(admin.token, r.id, { positionSec: 30, clientUpdatedAtMs: 1 })).toMatchObject({
      positionSec: 30
    })
  })

  test('recording deleted mid-request (FK violation P2003) maps to 404', async () => {
    const spy = spyOn(prisma.recording, 'findUnique').mockResolvedValue({
      status: 'completed',
      durationSec: 10
    } as never)
    try {
      const res = await patch(admin.token, randomUUID(), { positionSec: 1 })
      expect(res.status).toBe(404)
    } finally {
      spy.mockRestore()
    }
    expect(isForeignKeyViolation({ cause: { originalCode: '23503' } })).toBe(true)
    expect(isForeignKeyViolation(new Error('nope'))).toBe(false)
  })

  test('positions are scoped per user; DELETE only removes the caller scope', async () => {
    const r = await recording()
    await patch(admin.token, r.id, { positionSec: 100 })
    await patch(member.token, r.id, { positionSec: 200 })
    const del = await req(member.token, 'DELETE', `/api/recordings/${r.id}/playback`)
    expect(del.status).toBe(204)
    expect(del.headers.get('cache-control')).toBe(PRIVATE_NO_STORE)
    const rows = await prisma.recordingPlayback.findMany({ where: { recordingId: r.id } })
    expect(rows.map((p) => [p.scopeKey, p.userId, p.positionSec])).toEqual([[admin.id, admin.id, 100]])
    const map = await loadPlaybackMap({ userId: admin.id, scopeKey: admin.id }, [r.id, randomUUID()])
    expect(map.get(r.id)?.positionSec).toBe(100)
    expect(map.size).toBe(1)
  })

  test('AUTH_MODE=disabled uses the anonymous scope with a null userId', async () => {
    env.AUTH_MODE = 'disabled'
    const r = await recording()
    expect((await patch(null, r.id, { positionSec: 42 })).status).toBe(200)
    const row = await prisma.recordingPlayback.findFirst({ where: { recordingId: r.id } })
    expect(row).toMatchObject({ scopeKey: ANONYMOUS_SCOPE_KEY, userId: null, positionSec: 42 })
    const history = (await (await req(null, 'GET', '/api/recordings/history')).json()) as { total: number }
    expect(history.total).toBeGreaterThanOrEqual(1)
  })

  test('history: filters, deterministic (updatedAt DESC, id DESC) paging and Cache-Control', async () => {
    const a = await recording()
    const b = await recording()
    const c = await recording()
    await patch(admin.token, a.id, { positionSec: 10 })
    await patch(admin.token, b.id, { positionSec: 999, completed: true })
    await patch(admin.token, c.id, { positionSec: 0 })
    await patch(member.token, a.id, { positionSec: 5 })
    // Force an updatedAt tie so ordering must fall back to id DESC.
    const tie = new Date()
    await prisma.recordingPlayback.updateMany({ where: { scopeKey: admin.id }, data: { updatedAt: tie } })
    const rows = await prisma.recordingPlayback.findMany({ where: { scopeKey: admin.id } })
    const expectedOrder = rows.map((p) => p.id).sort((x, y) => (x < y ? 1 : -1))
    const recordingOrder = expectedOrder.map((id) => rows.find((p) => p.id === id)?.recordingId)

    const res = await req(admin.token, 'GET', '/api/recordings/history?limit=2&offset=0')
    expect(res.headers.get('cache-control')).toBe(PRIVATE_NO_STORE)
    const page1 = (await res.json()) as { items: Array<{ recording: { id: string } }>; total: number }
    const page2 = (await (await req(admin.token, 'GET', '/api/recordings/history?limit=2&offset=2')).json()) as {
      items: Array<{ recording: { id: string } }>
    }
    expect(page1.total).toBe(3)
    expect([...page1.items, ...page2.items].map((i) => i.recording.id)).toEqual(recordingOrder as string[])

    const filter = async (f: string) =>
      (
        (await (await req(admin.token, 'GET', `/api/recordings/history?filter=${f}`)).json()) as {
          items: Array<{ recording: { id: string }; playback: PlaybackJson }>
        }
      ).items.map((i) => i.recording.id)
    expect(await filter('in_progress')).toEqual([a.id])
    expect(await filter('completed')).toEqual([b.id])
  })

  test('playback rows cascade when the recording is deleted', async () => {
    const r = await recording()
    await upsertRecordingPlayback({ userId: admin.id, scopeKey: admin.id }, r.id, { positionSec: 3 })
    await prisma.recording.delete({ where: { id: r.id } })
    expect(await prisma.recordingPlayback.count({ where: { recordingId: r.id } })).toBe(0)
  })
})

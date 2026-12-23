// DB-backed tests for manual admission, unified DELETE, PATCH protected and direct download.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { createInMemoryAuthStore } from '@server/routes/auth.test'
import { setAuthStoreForTests } from '@server/services/auth-store'
import { _setChannelMuxMapForTests, _setTunerInventoryForTests } from '@server/services/mirakc-client'

const PREFIX = '__test_rec_crud__'
const CH = '9991001'
const CH2 = '9991002'
const MIN = 60_000
const ONE_GR = { tuners: [{ name: 't0', types: ['GR' as const], isAvailable: true, isFree: true }], stale: false }
const originalAuthMode = env.AUTH_MODE
const originalRecordingsDir = env.RECORDINGS_DIR
let recDir = ''
let admin = { token: '', id: '' }
let member = { token: '', id: '' }

const json = (token: string, method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {})
})

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.program.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingRule.deleteMany({ where: { name: { startsWith: PREFIX } } })
}

async function schedule(data: Record<string, unknown> = {}) {
  const startAt = new Date(Date.now() + 60 * MIN)
  return prisma.recordingSchedule.create({
    data: {
      channelId: CH,
      programId: `${PREFIX}${randomUUID()}`,
      title: `${PREFIX}sched`,
      startAt,
      endAt: new Date(startAt.getTime() + 30 * MIN),
      ...data
    }
  })
}

async function recording(opts: { bytes?: Uint8Array; status?: 'completed' | 'recording'; owner?: string | null } = {}) {
  const filePath = path.join(recDir, `${randomUUID()}.ts`)
  if (opts.bytes) await writeFile(filePath, opts.bytes)
  const s = await schedule({ status: 'completed', createdByUserId: opts.owner ?? null })
  return prisma.recording.create({
    data: {
      scheduleId: s.id,
      channelId: CH,
      title: `${PREFIX}rec`,
      startedAt: new Date(Date.now() - 60 * MIN),
      filePath: opts.status === 'recording' ? null : filePath,
      status: opts.status ?? 'completed'
    }
  })
}

const post = (token: string, body: Record<string, unknown>) =>
  app.request('/api/recordings', json(token, 'POST', { channelId: CH, title: `${PREFIX}manual`, ...body }))

describe('recording CRUD routes', () => {
  beforeAll(async () => {
    recDir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-rec-crud-')))
    env.RECORDINGS_DIR = recDir
    env.AUTH_MODE = 'auto'
    _setChannelMuxMapForTests(new Map())
  })

  beforeEach(async () => {
    _setTunerInventoryForTests(ONE_GR)
    resetRateLimitsForTests()
    setAuthStoreForTests(createInMemoryAuthStore())
    await cleanup()
    const setup = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-123' })
    })
    const a = (await setup.json()) as { token: string; user: { id: string } }
    admin = { token: a.token, id: a.user.id }
    const created = await app.request(
      '/api/users',
      json(admin.token, 'POST', { username: 'm1', displayName: 'M', password: 'member-password-123', role: 'member' })
    )
    const memberId = ((await created.json()) as { id: string }).id
    const login = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'm1', password: 'member-password-123' })
    })
    member = { token: ((await login.json()) as { token: string }).token, id: memberId }
    // Mirror the in-memory users into the DB so createdByUserId foreign keys resolve.
    for (const [id, username] of [
      [admin.id, `${PREFIX}admin`],
      [member.id, `${PREFIX}m1`]
    ] as const) {
      await prisma.user.upsert({
        where: { id },
        update: {},
        create: { id, username: `${username}-${id}`, displayName: 'x', passwordHash: 'x' }
      })
    }
  })

  afterAll(async () => {
    await cleanup()
    await prisma.user.deleteMany({ where: { username: { startsWith: PREFIX } } })
    setAuthStoreForTests(null)
    _setTunerInventoryForTests(undefined)
    _setChannelMuxMapForTests(null)
    env.AUTH_MODE = originalAuthMode
    env.RECORDINGS_DIR = originalRecordingsDir
    await rm(recDir, { recursive: true, force: true })
  })

  test('POST: duplicate active programId -> 409', async () => {
    const s = await schedule()
    const res = await post(admin.token, { programId: s.programId, startAt: s.startAt, endAt: s.endAt })
    expect(res.status).toBe(409)
  })

  test('POST: new manual vs incumbent manual (even earlier-starting) -> 409 with zero DB writes', async () => {
    const incumbent = await schedule({ isManual: true })
    const before = await prisma.recordingSchedule.count({ where: { title: { startsWith: PREFIX } } })
    const res = await post(admin.token, {
      channelId: CH2,
      programId: `${PREFIX}${randomUUID()}`,
      startAt: new Date(incumbent.startAt.getTime() - 10 * MIN).toISOString(),
      endAt: new Date(incumbent.startAt.getTime() + 5 * MIN).toISOString()
    })
    expect(res.status).toBe(409)
    expect(await prisma.recordingSchedule.count({ where: { title: { startsWith: PREFIX } } })).toBe(before)
  })

  test('POST: manual vs rule schedule -> 201 and atomically demotes the rule schedule', async () => {
    const r = await prisma.recordingRule.create({
      data: { name: `${PREFIX}rule`, channelIds: [], genres: [], dayOfWeek: [] }
    })
    const ruleSched = await schedule({ ruleId: r.id })
    const res = await post(admin.token, {
      channelId: CH2,
      programId: `${PREFIX}${randomUUID()}`,
      startAt: ruleSched.startAt.toISOString(),
      endAt: ruleSched.endAt.toISOString()
    })
    expect(res.status).toBe(201)
    const demoted = await prisma.recordingSchedule.findUnique({ where: { id: ruleSched.id } })
    expect(demoted).toMatchObject({ status: 'failed', failureReason: 'tuner_conflict' })
  })

  test('POST: margins tracked against EPG program; unknown program pins customTime', async () => {
    const startAt = new Date(Date.now() + 60 * MIN)
    const prog = await prisma.program.create({
      data: {
        id: `${PREFIX}${randomUUID()}`,
        channelId: CH,
        title: `${PREFIX}p`,
        startAt,
        endAt: new Date(startAt.getTime() + 30 * MIN)
      }
    })
    const res = await post(admin.token, {
      programId: prog.id,
      startAt: new Date(startAt.getTime() - MIN).toISOString(),
      endAt: new Date(prog.endAt.getTime() + 2 * MIN).toISOString()
    })
    expect(res.status).toBe(201)
    const id = ((await res.json()) as { id: string }).id
    expect(await prisma.recordingSchedule.findUnique({ where: { id } })).toMatchObject({
      marginStartSec: 60,
      marginEndSec: 120,
      customTime: false,
      createdByUserId: admin.id
    })
    _setTunerInventoryForTests(null)
    const custom = await post(admin.token, {
      programId: `${PREFIX}${randomUUID()}`,
      startAt: new Date(Date.now() + 90 * MIN).toISOString(),
      endAt: new Date(Date.now() + 120 * MIN).toISOString()
    })
    const customId = ((await custom.json()) as { id: string }).id
    expect(await prisma.recordingSchedule.findUnique({ where: { id: customId } })).toMatchObject({ customTime: true })
  })

  test('DELETE pending schedule -> soft-cancel (failureReason null, row retained); non-owner member 403', async () => {
    const s = await schedule({ createdByUserId: admin.id })
    expect((await app.request(`/api/recordings/${s.id}`, json(member.token, 'DELETE'))).status).toBe(403)
    expect((await app.request(`/api/recordings/${s.id}`, json(admin.token, 'DELETE'))).status).toBe(204)
    expect(await prisma.recordingSchedule.findUnique({ where: { id: s.id } })).toMatchObject({
      status: 'cancelled',
      failureReason: null
    })
    expect((await app.request(`/api/recordings/${s.id}`, json(admin.token, 'DELETE'))).status).toBe(409)
  })

  test('DELETE orphan recording schedule (not in memory) reconciles schedule and Recording', async () => {
    const s = await schedule({ status: 'recording', startAt: new Date(Date.now() - 5 * MIN) })
    const rec = await prisma.recording.create({
      data: { scheduleId: s.id, channelId: CH, title: `${PREFIX}orphan`, startedAt: new Date(), status: 'recording' }
    })
    expect((await app.request(`/api/recordings/${s.id}`, json(admin.token, 'DELETE'))).status).toBe(204)
    expect((await prisma.recordingSchedule.findUnique({ where: { id: s.id } }))?.status).toBe('cancelled')
    expect((await prisma.recording.findUnique({ where: { id: rec.id } }))?.status).toBe('failed')
  })

  test('DELETE recording: protected -> 409; admin ?force=true -> 204, file removed, schedule retained', async () => {
    const rec = await recording({ bytes: new Uint8Array(188) })
    await prisma.recording.update({ where: { id: rec.id }, data: { protected: true } })
    expect((await app.request(`/api/recordings/${rec.id}`, json(admin.token, 'DELETE'))).status).toBe(409)
    expect((await app.request(`/api/recordings/${rec.id}?force=true`, json(admin.token, 'DELETE'))).status).toBe(204)
    expect(await prisma.recording.findUnique({ where: { id: rec.id } })).toBeNull()
    expect(await prisma.recordingSchedule.findUnique({ where: { id: rec.scheduleId } })).not.toBeNull()
    expect(
      await access(rec.filePath as string).then(
        () => true,
        () => false
      )
    ).toBe(false)
  })

  test('DELETE recording: in progress -> 409; unknown id -> 404', async () => {
    const rec = await recording({ status: 'recording' })
    expect((await app.request(`/api/recordings/${rec.id}`, json(admin.token, 'DELETE'))).status).toBe(409)
    expect((await app.request(`/api/recordings/${randomUUID()}`, json(admin.token, 'DELETE'))).status).toBe(404)
  })

  test('PATCH protected: RBAC 403 for non-owner, owner may toggle, then delete succeeds after unprotect', async () => {
    const adminRec = await recording({ bytes: new Uint8Array(188), owner: admin.id })
    expect(
      (await app.request(`/api/recordings/${adminRec.id}`, json(member.token, 'PATCH', { protected: true }))).status
    ).toBe(403)
    const own = await recording({ bytes: new Uint8Array(188), owner: member.id })
    const res = await app.request(`/api/recordings/${own.id}`, json(member.token, 'PATCH', { protected: true }))
    expect(res.status).toBe(200)
    expect(((await res.json()) as { protected: boolean }).protected).toBe(true)
    expect((await app.request(`/api/recordings/${own.id}?force=true`, json(member.token, 'DELETE'))).status).toBe(409)
    await app.request(`/api/recordings/${own.id}`, json(member.token, 'PATCH', { protected: false }))
    expect((await app.request(`/api/recordings/${own.id}`, json(member.token, 'DELETE'))).status).toBe(204)
  })

  describe('GET/HEAD /api/recordings/:id/file', () => {
    const get = (id: string, headers: Record<string, string> = {}, method = 'GET') =>
      app.request(`/api/recordings/${id}/file`, {
        method,
        headers: { Authorization: `Bearer ${admin.token}`, ...headers }
      })
    const bytes = new Uint8Array(Array.from({ length: 100 }, (_, i) => i))

    test('401 unauthenticated; 200 full with ETag/Last-Modified/Content-Disposition', async () => {
      const rec = await recording({ bytes })
      expect((await app.request(`/api/recordings/${rec.id}/file`)).status).toBe(401)
      const res = await get(rec.id)
      expect(res.status).toBe(200)
      expect(res.headers.get('etag')).toMatch(/^W\/"100-\d+"$/)
      expect(res.headers.get('last-modified')).toBeTruthy()
      expect(res.headers.get('accept-ranges')).toBe('bytes')
      expect(res.headers.get('content-disposition')).toContain('attachment;')
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
    })

    test('206 ranges (prefix, suffix, clamped) / 200 malformed + mismatched If-Range / 416 unsatisfiable', async () => {
      const rec = await recording({ bytes })
      const r1 = await get(rec.id, { Range: 'bytes=0-3' })
      expect(r1.status).toBe(206)
      expect(r1.headers.get('content-range')).toBe('bytes 0-3/100')
      expect(new Uint8Array(await r1.arrayBuffer())).toEqual(bytes.slice(0, 4))
      const r2 = await get(rec.id, { Range: 'bytes=-2' })
      expect(new Uint8Array(await r2.arrayBuffer())).toEqual(bytes.slice(98))
      expect((await get(rec.id, { Range: 'bytes=0-999999' })).headers.get('content-range')).toBe('bytes 0-99/100')
      expect((await get(rec.id, { Range: 'bytes=0-1, 5-6' })).status).toBe(200)
      expect((await get(rec.id, { Range: 'bytes=0-3', 'If-Range': 'W/"nope"' })).status).toBe(200)
      const bad = await get(rec.id, { Range: 'bytes=500-' })
      expect(bad.status).toBe(416)
      expect(bad.headers.get('content-range')).toBe('bytes */100')
      const head = await get(rec.id, { Range: 'bytes=0-3' }, 'HEAD')
      expect(head.status).toBe(206)
      expect(head.headers.get('content-length')).toBe('4')
    })

    test('404 missing / uncontained file, 409 still recording', async () => {
      const missing = await recording()
      expect((await get(missing.id)).status).toBe(404)
      const outside = await recording({ bytes })
      await prisma.recording.update({ where: { id: outside.id }, data: { filePath: '/etc/hosts' } })
      expect((await get(outside.id)).status).toBe(404)
      const live = await recording({ status: 'recording' })
      expect((await get(live.id)).status).toBe(409)
    })
  })
})

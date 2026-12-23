// DB-backed route tests for encode jobs. Mounted on a local app (app.ts wiring happens in Step 2)
// with an injected auth context so RBAC can be exercised without the auth store.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { encodeJobsRoute, recordingEncodeRoute } from '@server/routes/encode-jobs'
import type { EncodeJob, EncodeJobListResponse } from '@server/schemas/encode-profile.dto'
import type { AuthContextValue } from '@server/services/auth-service'
import { _resetEncodeHooksForTests } from '@server/services/encode-hooks'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

const PREFIX = '__test_encjobs__'
const originalDir = env.RECORDINGS_DIR
const originalAuthMode = env.AUTH_MODE
let dir = ''
let profileId = ''
let defaultProfileId = ''
let memberId = ''
let previousDefaults: string[] = []
let currentAuth: AuthContextValue | null = null

const asUser = (id: string, role: 'admin' | 'member') => ({ user: { id, role } }) as unknown as AuthContextValue

const app = new Hono<{ Variables: AuthVariables }>()
  .use('*', async (c, next) => {
    c.set('auth', currentAuth)
    await next()
  })
  .onError((err, c) => c.json({ error: err.message }, err instanceof HTTPException ? err.status : 500))
  .route('/api/encode-jobs', encodeJobsRoute)
  .route('/api/recordings', recordingEncodeRoute)

async function makeRecording(opts: { owner?: string | null; status?: 'completed' | 'recording'; file?: boolean } = {}) {
  const filePath = path.join(dir, `${PREFIX}${randomUUID()}.ts`)
  if (opts.file !== false) await writeFile(filePath, 'bytes')
  const s = await prisma.recordingSchedule.create({
    data: {
      channelId: '1',
      programId: `${PREFIX}${randomUUID()}`,
      title: `${PREFIX}s`,
      startAt: new Date(),
      endAt: new Date(),
      status: 'completed',
      createdByUserId: opts.owner ?? null
    }
  })
  return prisma.recording.create({
    data: {
      scheduleId: s.id,
      channelId: '1',
      title: `${PREFIX}rec`,
      startedAt: new Date(),
      filePath,
      status: opts.status ?? 'completed'
    }
  })
}

const postEncode = (id: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(`/api/recordings/${id}/encode`, {
    method: 'POST',
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
}

describe('encode job routes', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-encjobs-')))
    env.RECORDINGS_DIR = dir
    await cleanup()
    await prisma.encodeProfile.deleteMany({ where: { name: { startsWith: PREFIX } } })
    // The bodyless default must resolve to an isDefault profile; make ours the only default.
    previousDefaults = (await prisma.encodeProfile.findMany({ where: { isDefault: true }, select: { id: true } })).map(
      (p) => p.id
    )
    await prisma.encodeProfile.updateMany({ where: { isDefault: true }, data: { isDefault: false } })
    defaultProfileId = (
      await prisma.encodeProfile.create({
        data: { name: `${PREFIX}default`, isDefault: true, timing: 'idle', deleteOriginal: true }
      })
    ).id
    profileId = (await prisma.encodeProfile.create({ data: { name: `${PREFIX}explicit`, codec: 'hevc' } })).id
    memberId = randomUUID()
    await prisma.user.create({
      data: { id: memberId, username: `${PREFIX}m-${memberId}`, displayName: 'm', passwordHash: 'x' }
    })
  })

  beforeEach(() => {
    env.AUTH_MODE = 'disabled'
    currentAuth = null
    _resetEncodeHooksForTests()
  })

  afterEach(cleanup)

  afterAll(async () => {
    await prisma.encodeProfile.deleteMany({ where: { name: { startsWith: PREFIX } } })
    await prisma.encodeProfile.updateMany({ where: { id: { in: previousDefaults } }, data: { isDefault: true } })
    await prisma.user.deleteMany({ where: { username: { startsWith: PREFIX } } })
    env.RECORDINGS_DIR = originalDir
    env.AUTH_MODE = originalAuthMode
    await rm(dir, { recursive: true, force: true })
  })

  test('POST bodyless (no Content-Type) uses the default profile and its settings', async () => {
    const rec = await makeRecording()
    const res = await postEncode(rec.id)
    expect(res.status).toBe(201)
    const job = (await res.json()) as EncodeJob & Record<string, unknown>
    expect(job).toMatchObject({
      recordingId: rec.id,
      profileId: defaultProfileId,
      profileName: `${PREFIX}default`,
      recordingTitle: `${PREFIX}rec`,
      status: 'pending',
      timing: 'idle',
      deleteOriginal: true,
      progress: 0
    })
    expect(job.tempOutputPath).toBeUndefined()
    expect(job.pendingOriginalDeletePaths).toBeUndefined()
    expect(job.outputPath).toBeUndefined()
  })

  test('POST explicit profile + overrides; 409 on duplicate active job', async () => {
    const rec = await makeRecording()
    const res = await postEncode(rec.id, { profileId, deleteOriginal: false, timing: 'immediate' })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ profileId, timing: 'immediate', deleteOriginal: false })
    expect((await postEncode(rec.id, {})).status).toBe(409)
  })

  test('POST validation: unknown profile 404, malformed JSON 400, not completed 409, missing file 422', async () => {
    const rec = await makeRecording()
    expect((await postEncode(rec.id, { profileId: randomUUID() })).status).toBe(404)
    const bad = await app.request(`/api/recordings/${rec.id}/encode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{nope'
    })
    expect(bad.status).toBe(400)
    expect((await postEncode((await makeRecording({ status: 'recording' })).id)).status).toBe(409)
    expect((await postEncode((await makeRecording({ file: false })).id)).status).toBe(422)
    expect((await postEncode(randomUUID())).status).toBe(404)
  })

  test("RBAC: a member cannot encode or cancel another user's recording", async () => {
    env.AUTH_MODE = 'required'
    const foreign = await makeRecording({ owner: null })
    const own = await makeRecording({ owner: memberId })
    currentAuth = asUser(memberId, 'member')
    expect((await postEncode(foreign.id)).status).toBe(403)
    expect((await postEncode(own.id)).status).toBe(201)
    const job = await prisma.encodeJob.create({ data: { recordingId: foreign.id, profileId } })
    expect((await app.request(`/api/encode-jobs/${job.id}`, { method: 'DELETE' })).status).toBe(403)
    const list = (await (await app.request('/api/encode-jobs')).json()) as EncodeJobListResponse
    expect(list.jobs.every((j) => j.recordingId === own.id)).toBe(true)
    currentAuth = asUser(randomUUID(), 'admin')
    expect((await app.request(`/api/encode-jobs/${job.id}`, { method: 'DELETE' })).status).toBe(204)
  })

  test('GET lists with filters and pagination', async () => {
    const a = await makeRecording()
    const b = await makeRecording()
    await prisma.encodeJob.create({ data: { recordingId: a.id, profileId } })
    await prisma.encodeJob.create({ data: { recordingId: b.id, profileId, status: 'failed', errorReason: 'x' } })
    const all = (await (await app.request(`/api/encode-jobs?recordingId=${a.id}`)).json()) as EncodeJobListResponse
    expect(all.total).toBe(1)
    expect(all.jobs[0]).toMatchObject({ recordingId: a.id, profileName: `${PREFIX}explicit` })
    const failed = (await (
      await app.request(`/api/encode-jobs?status=failed&recordingId=${b.id}`)
    ).json()) as EncodeJobListResponse
    expect(failed.jobs.map((j) => j.errorReason)).toEqual(['x'])
    expect((await app.request('/api/encode-jobs?limit=0')).status).toBe(400)
  })

  test('DELETE: pending -> 204 cancelled, stale running -> 204, terminal -> 409, missing -> 404', async () => {
    const rec = await makeRecording()
    const pending = await prisma.encodeJob.create({ data: { recordingId: rec.id, profileId } })
    expect((await app.request(`/api/encode-jobs/${pending.id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await prisma.encodeJob.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe('cancelled')

    const running = await prisma.encodeJob.create({ data: { recordingId: rec.id, profileId, status: 'running' } })
    expect((await app.request(`/api/encode-jobs/${running.id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await prisma.encodeJob.findUniqueOrThrow({ where: { id: running.id } })).status).toBe('cancelled')

    const done = await prisma.encodeJob.create({ data: { recordingId: rec.id, profileId, status: 'completed' } })
    expect((await app.request(`/api/encode-jobs/${done.id}`, { method: 'DELETE' })).status).toBe(409)
    expect((await app.request(`/api/encode-jobs/${randomUUID()}`, { method: 'DELETE' })).status).toBe(404)
  })
})

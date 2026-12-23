// DB-backed tests for the dynamic encode concurrency setting (GET/PATCH /api/encode-settings) and its
// live effect on the encode queue. FFmpeg / ffprobe are replaced by gated in-process fakes.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app as realApp } from '@server/app'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { encodeSettingsRoute } from '@server/routes/encode-settings'
import type { EncodeSettingsResponse } from '@server/schemas/encode-settings.dto'
import type { AuthContextValue } from '@server/services/auth-service'
import {
  _encodeQueueStateForTests,
  _resetEncodeQueueForTests,
  kickDrain,
  startEncodeQueue
} from '@server/services/encode-queue'
import { _setEncodeRunnerDepsForTests } from '@server/services/encode-runner'
import { _setAdvisoryLockBypassForTests, acquireRecordingManagerLock } from '@server/services/recording-lock'
import {
  _resetServerSettingsForTests,
  ENCODE_CONCURRENCY_KEY,
  getEncodeConcurrency,
  loadServerSettings,
  setEncodeConcurrency
} from '@server/services/server-settings'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

const PREFIX = '__test_encset__'
const originalDir = env.RECORDINGS_DIR
const originalConcurrency = env.ENCODE_CONCURRENCY
const originalAuthMode = env.AUTH_MODE
let savedRow: { value: string } | null = null
let dir = ''
let profileId = ''
let currentAuth: AuthContextValue | null = null

const asUser = (role: 'admin' | 'member') => ({ user: { id: randomUUID(), role } }) as unknown as AuthContextValue

const app = new Hono<{ Variables: AuthVariables }>()
  .use('*', async (c, next) => {
    c.set('auth', currentAuth)
    await next()
  })
  .onError((err, c) => c.json({ error: err.message }, err instanceof HTTPException ? err.status : 500))
  .route('/api/encode-settings', encodeSettingsRoute)

const getSettings = () => app.request('/api/encode-settings')
const patchRaw = (body: string) =>
  app.request('/api/encode-settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body })
const patchSettings = (body: unknown) => patchRaw(JSON.stringify(body))
const readJson = async (res: Response) => (await res.json()) as EncodeSettingsResponse
const storedRow = () => prisma.serverSetting.findUnique({ where: { key: ENCODE_CONCURRENCY_KEY } })

// --- fake runner (same pattern as encode-queue.test.ts) ---------------------
const releases = new Map<string, () => void>()
const aborted: string[] = []
function installFakes() {
  releases.clear()
  aborted.length = 0
  _setEncodeRunnerDepsForTests({
    probe: async () => ({ durationSec: 1800, videoStreams: 1, audioStreams: 1 }),
    runProcess: async (args, signal, onLine) => {
      const out = args.at(-1) as string
      await writeFile(out, 'encoded-bytes')
      onLine('out_time_us=900000000')
      const input = args[args.indexOf('-i') + 1] as string
      await new Promise<void>((resolve) => {
        releases.set(input, resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      if (signal.aborted) aborted.push(input)
      return signal.aborted ? { exitCode: null, stderrTail: 'killed' } : { exitCode: 0, stderrTail: '' }
    }
  })
}

function deferred(): { release: () => void; promise: Promise<void> } {
  let release = () => {}
  const promise = new Promise<void>((r) => {
    release = r
  })
  return { release, promise }
}
type ClaimArgs = { where: { id?: string; status?: string }; data: { status?: string } }

async function waitFor(fn: () => Promise<boolean> | boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await Bun.sleep(10)
  }
  throw new Error('waitFor timed out')
}

async function makeRecordingWithJob() {
  const filePath = path.join(dir, `${PREFIX}${randomUUID()}.ts`)
  await writeFile(filePath, 'source-bytes')
  const s = await prisma.recordingSchedule.create({
    data: {
      channelId: '1',
      programId: `${PREFIX}${randomUUID()}`,
      title: `${PREFIX}s`,
      startAt: new Date(),
      endAt: new Date(),
      status: 'completed'
    }
  })
  const rec = await prisma.recording.create({
    data: {
      scheduleId: s.id,
      channelId: '1',
      title: `${PREFIX}rec`,
      startedAt: new Date(),
      filePath,
      status: 'completed',
      durationSec: 1800
    }
  })
  const job = await prisma.encodeJob.create({ data: { recordingId: rec.id, profileId } })
  return { filePath, jobId: job.id }
}

const jobStatus = async (id: string) => (await prisma.encodeJob.findUniqueOrThrow({ where: { id } })).status
const runningCount = () => _encodeQueueStateForTests().running.length

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.serverSetting.deleteMany({ where: { key: ENCODE_CONCURRENCY_KEY } })
}

describe('encode settings', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-encset-')))
    env.RECORDINGS_DIR = dir
    _setAdvisoryLockBypassForTests(true)
    await acquireRecordingManagerLock()
    // Preserve a developer's real setting across the run.
    savedRow = await storedRow()
    await cleanup()
    profileId = (
      await prisma.encodeProfile.upsert({
        where: { name: `${PREFIX}profile` },
        update: {},
        create: { name: `${PREFIX}profile` }
      })
    ).id
  })

  beforeEach(() => {
    installFakes()
    env.ENCODE_CONCURRENCY = 2
    env.AUTH_MODE = 'disabled'
    currentAuth = null
    _resetServerSettingsForTests()
  })

  afterEach(async () => {
    for (const release of releases.values()) release()
    await _resetEncodeQueueForTests()
    await cleanup()
    _resetServerSettingsForTests()
  })

  afterAll(async () => {
    _setEncodeRunnerDepsForTests(null)
    await prisma.encodeProfile.deleteMany({ where: { name: { startsWith: PREFIX } } })
    if (savedRow) {
      await prisma.serverSetting.create({ data: { key: ENCODE_CONCURRENCY_KEY, value: savedRow.value } })
    }
    env.RECORDINGS_DIR = originalDir
    env.ENCODE_CONCURRENCY = originalConcurrency
    env.AUTH_MODE = originalAuthMode
    _resetServerSettingsForTests()
    await rm(dir, { recursive: true, force: true })
  })

  test('GET falls back to env.ENCODE_CONCURRENCY when unset', async () => {
    const res = await getSettings()
    expect(res.status).toBe(200)
    expect(await readJson(res)).toEqual({ concurrency: 2, envDefault: 2, min: 1, max: 8, runningCount: 0 })
    // The unset fallback tracks env changes (encode-queue.test.ts relies on this).
    env.ENCODE_CONCURRENCY = 3
    expect(getEncodeConcurrency()).toBe(3)
  })

  test('PATCH persists, updates the cache and survives a reload', async () => {
    const res = await patchSettings({ concurrency: 4 })
    expect(res.status).toBe(200)
    expect(await readJson(res)).toMatchObject({ concurrency: 4, envDefault: 2 })
    expect((await storedRow())?.value).toBe('4')
    expect(getEncodeConcurrency()).toBe(4)
    _resetServerSettingsForTests()
    expect(getEncodeConcurrency()).toBe(2)
    await loadServerSettings()
    expect(getEncodeConcurrency()).toBe(4)
    expect(await readJson(await getSettings())).toMatchObject({ concurrency: 4, envDefault: 2 })
  })

  test('GET lazily loads the persisted value', async () => {
    await prisma.serverSetting.create({ data: { key: ENCODE_CONCURRENCY_KEY, value: '6' } })
    expect(await readJson(await getSettings())).toMatchObject({ concurrency: 6, envDefault: 2 })
  })

  test.each(['invalid', '99', '0', '2.5', ' 07', ''])('corrupted stored value %p falls back to env', async (raw) => {
    await prisma.serverSetting.create({ data: { key: ENCODE_CONCURRENCY_KEY, value: raw } })
    await loadServerSettings()
    expect(getEncodeConcurrency()).toBe(2)
    expect(await readJson(await getSettings())).toMatchObject({ concurrency: 2 })
  })

  test('PATCH rejects invalid bodies with 400 and leaves the setting untouched', async () => {
    for (const body of [{ concurrency: 0 }, { concurrency: 9 }, { concurrency: -1 }, { concurrency: 2.5 }]) {
      expect((await patchSettings(body)).status).toBe(400)
    }
    for (const body of [{ concurrency: '2' }, { concurrency: true }, { concurrency: null }, {}, []]) {
      expect((await patchSettings(body)).status).toBe(400)
    }
    expect((await patchRaw('{not json')).status).toBe(400)
    expect(await storedRow()).toBeNull()
    expect(getEncodeConcurrency()).toBe(2)
  })

  test('PATCH accepts the boundary values 1 and 8', async () => {
    for (const concurrency of [1, 8]) {
      const res = await patchSettings({ concurrency })
      expect(res.status).toBe(200)
      expect((await readJson(res)).concurrency).toBe(concurrency)
      expect((await storedRow())?.value).toBe(String(concurrency))
    }
  })

  test('concurrent writes are serialized: DB and cache agree on the last write', async () => {
    const values = [3, 7, 1, 5, 8, 2, 6, 4]
    const results = await Promise.all(values.map((v) => setEncodeConcurrency(v)))
    expect(results.map((r) => r.previous)).toEqual([2, ...values.slice(0, -1)])
    expect(getEncodeConcurrency()).toBe(4)
    expect((await storedRow())?.value).toBe('4')
    const responses = await Promise.all([5, 6, 7].map((concurrency) => patchSettings({ concurrency })))
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200])
    expect((await storedRow())?.value).toBe(String(getEncodeConcurrency()))
    expect(getEncodeConcurrency()).toBe(7)
  })

  test('auth: 401 unauthenticated, 403 member, 200 admin when enforced; open when disabled', async () => {
    env.AUTH_MODE = 'required'
    currentAuth = null
    expect((await getSettings()).status).toBe(401)
    expect((await patchSettings({ concurrency: 3 })).status).toBe(401)
    currentAuth = asUser('member')
    expect((await getSettings()).status).toBe(403)
    expect((await patchSettings({ concurrency: 3 })).status).toBe(403)
    // Guard runs before validation: members get 403, not 400, for invalid bodies.
    expect((await patchSettings({ concurrency: 99 })).status).toBe(403)
    expect(await storedRow()).toBeNull()
    currentAuth = asUser('admin')
    expect((await getSettings()).status).toBe(200)
    expect((await patchSettings({ concurrency: 3 })).status).toBe(200)
    env.AUTH_MODE = 'disabled'
    currentAuth = null
    expect((await getSettings()).status).toBe(200)
  })

  test('route is mounted on the real app', async () => {
    const res = await realApp.request('/api/encode-settings')
    expect(res.status).toBe(200)
    expect(await readJson(res)).toMatchObject({ concurrency: 2, min: 1, max: 8 })
  })

  test('raising the limit drains pending jobs immediately', async () => {
    await setEncodeConcurrency(1)
    const jobs = [await makeRecordingWithJob(), await makeRecordingWithJob(), await makeRecordingWithJob()]
    startEncodeQueue()
    await waitFor(() => releases.size === 1)
    await Bun.sleep(50)
    expect(runningCount()).toBe(1)
    expect((await readJson(await getSettings())).runningCount).toBe(1)

    const res = await patchSettings({ concurrency: 3 })
    expect(await readJson(res)).toMatchObject({ concurrency: 3 })
    // No manual kickDrain(): the PATCH itself fills the new slots.
    await waitFor(() => releases.size === 3)
    expect(runningCount()).toBe(3)
    expect((await readJson(await getSettings())).runningCount).toBe(3)
    for (const j of jobs) expect(await jobStatus(j.jobId)).toBe('running')
  })

  test('lowering the limit lets running jobs finish and gates new claims until below it', async () => {
    await setEncodeConcurrency(3)
    const jobs = [await makeRecordingWithJob(), await makeRecordingWithJob(), await makeRecordingWithJob()]
    startEncodeQueue()
    await waitFor(() => releases.size === 3)

    expect((await patchSettings({ concurrency: 1 })).status).toBe(200)
    const fourth = await makeRecordingWithJob()
    await Bun.sleep(100)
    expect(aborted).toEqual([])
    expect(await readJson(await getSettings())).toMatchObject({ concurrency: 1, runningCount: 3 })
    expect(await jobStatus(fourth.jobId)).toBe('pending')

    const finish = async (i: number, remaining: number) => {
      const job = jobs[i] as (typeof jobs)[number]
      releases.get(job.filePath)?.()
      await waitFor(async () => (await jobStatus(job.jobId)) === 'completed' && runningCount() === remaining)
    }
    await finish(0, 2)
    await Bun.sleep(50)
    expect(await jobStatus(fourth.jobId)).toBe('pending')
    await finish(1, 1)
    await Bun.sleep(50)
    expect(await jobStatus(fourth.jobId)).toBe('pending')

    const third = jobs[2] as (typeof jobs)[number]
    releases.get(third.filePath)?.()
    // DB flips to `running` before the fake process registers its release gate.
    await waitFor(async () => (await jobStatus(fourth.jobId)) === 'running' && releases.has(fourth.filePath))
    expect(runningCount()).toBe(1)
    releases.get(fourth.filePath)?.()
    await waitFor(async () => (await jobStatus(fourth.jobId)) === 'completed')
    expect(aborted).toEqual([])
    for (const j of jobs) expect(await jobStatus(j.jobId)).toBe('completed')
  })

  test('lowering the limit during an in-flight claim requeues the claimed job instead of starting it', async () => {
    await setEncodeConcurrency(2)
    const jobs = [await makeRecordingWithJob(), await makeRecordingWithJob()]
    const claimed = deferred()
    const resumeClaim = deferred()
    const updateMany = prisma.encodeJob.updateMany.bind(prisma.encodeJob)
    let claims = 0
    let pausedId = ''
    const spy = spyOn(prisma.encodeJob, 'updateMany').mockImplementation((async (args: ClaimArgs) => {
      const res = await updateMany(args as never)
      if (args.where.status === 'pending' && args.data.status === 'running' && ++claims === 2) {
        pausedId = args.where.id as string
        claimed.release()
        await resumeClaim.promise
      }
      return res
    }) as never)
    try {
      startEncodeQueue()
      await claimed.promise
      expect(await jobStatus(pausedId)).toBe('running')
      await setEncodeConcurrency(1)
      resumeClaim.release()
      await waitFor(async () => (await jobStatus(pausedId)) === 'pending')
      await kickDrain()
      await Bun.sleep(50)
      expect(runningCount()).toBe(1)
      expect(releases.size).toBe(1)
      const row = prisma.encodeJob.findUniqueOrThrow({ where: { id: pausedId } })
      expect(await row).toMatchObject({ status: 'pending', startedAt: null, progress: 0 })
    } finally {
      spy.mockRestore()
    }
    // The requeued job is still claimable once the running one finishes.
    const [paused, other] = jobs[0]?.jobId === pausedId ? jobs : [...jobs].reverse()
    releases.get(other?.filePath ?? '')?.()
    await waitFor(async () => (await jobStatus(pausedId)) === 'running' && releases.has(paused?.filePath ?? ''))
    expect(runningCount()).toBe(1)
  })

  test('lowering the limit while candidates are being fetched skips the claim entirely', async () => {
    await setEncodeConcurrency(2)
    const jobs = [await makeRecordingWithJob(), await makeRecordingWithJob()]
    const fetched = deferred()
    const resumeFetch = deferred()
    const findMany = prisma.encodeJob.findMany.bind(prisma.encodeJob)
    let paused = false
    const spy = spyOn(prisma.encodeJob, 'findMany').mockImplementation((async (args: never) => {
      const rows = await findMany(args)
      // Second drain iteration: one job is running and the other is about to be claimed.
      if (!paused && runningCount() === 1) {
        paused = true
        fetched.release()
        await resumeFetch.promise
      }
      return rows
    }) as never)
    try {
      startEncodeQueue()
      await fetched.promise
      await setEncodeConcurrency(1)
      resumeFetch.release()
      await kickDrain()
      await Bun.sleep(50)
      expect(runningCount()).toBe(1)
      expect(releases.size).toBe(1)
      expect((await Promise.all(jobs.map((j) => jobStatus(j.jobId)))).sort()).toEqual(['pending', 'running'])
    } finally {
      spy.mockRestore()
    }
  })
})

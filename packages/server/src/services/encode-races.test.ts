// Regression tests for encode swap / claim / cancellation races (review findings #3, #6, #7, #8).
// DB-backed; FFmpeg and ffprobe are replaced by in-process fakes.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { encodeJobsRoute } from '@server/routes/encode-jobs'
import { notifyEncodeActivityChanged } from '@server/services/encode-hooks'
import {
  _encodeQueueStateForTests,
  _resetEncodeQueueForTests,
  cancelRunningEncodeJob,
  startEncodeQueue
} from '@server/services/encode-queue'
import { _setEncodeRunnerDepsForTests } from '@server/services/encode-runner'
import { _setSwapTransactionForTests } from '@server/services/encode-swap'
import { _setAdvisoryLockBypassForTests, acquireRecordingManagerLock } from '@server/services/recording-lock'
import { registerStreamHooks } from '@server/services/stream-hooks'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

const PREFIX = '__test_encrace__'
const originalDir = env.RECORDINGS_DIR
const originalAuthMode = env.AUTH_MODE
let dir = ''
let outside = ''
let profileId = ''
let unbindStream: (() => void) | null = null
let started = 0
let release: (() => void) | null = null

const app = new Hono<{ Variables: AuthVariables }>()
  .onError((err, c) => c.json({ error: err.message }, err instanceof HTTPException ? err.status : 500))
  .route('/api/encode-jobs', encodeJobsRoute)

function installFakes(opts: { gated?: boolean } = {}) {
  started = 0
  let open = () => {}
  const gate = opts.gated ? new Promise<void>((r) => (open = r)) : null
  release = open
  _setEncodeRunnerDepsForTests({
    probe: async () => ({ durationSec: 1800, videoStreams: 1, audioStreams: 1 }),
    runProcess: async (args, signal) => {
      started += 1
      await writeFile(args.at(-1) as string, 'encoded-bytes')
      if (gate && !signal.aborted) {
        await Promise.race([gate, new Promise((r) => signal.addEventListener('abort', r, { once: true }))])
      }
      return signal.aborted ? { exitCode: null, stderrTail: 'killed' } : { exitCode: 0, stderrTail: '' }
    }
  })
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false
  )
async function waitFor(fn: () => Promise<boolean> | boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await Bun.sleep(10)
  }
  throw new Error('waitFor timed out')
}
const job = (id: string) => prisma.encodeJob.findUniqueOrThrow({ where: { id } })
const rec = (id: string) => prisma.recording.findUniqueOrThrow({ where: { id } })

async function makeRecording(opts: { thumb?: boolean; ext?: '.ts' | '.mp4' } = {}) {
  const stem = `${PREFIX}${randomUUID()}`
  const filePath = path.join(dir, `${stem}${opts.ext ?? '.ts'}`)
  await writeFile(filePath, 'source-bytes')
  if (opts.thumb) await writeFile(path.join(dir, `${stem}_thumb.jpg`), 'jpg')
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
  return prisma.recording.create({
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
}
/** Collision-free output of an `.mp4` source (its thumbnail stem differs from the source's). */
const encOf = (r: { filePath: string | null }, jobId: string) =>
  (r.filePath as string).replace(/\.mp4$/, `.enc.${jobId.slice(0, 8)}.mp4`)
const thumbOf = (media: string) => media.replace(/\.(ts|mp4)$/, '_thumb.jpg')

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
}

describe('encode races', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-encrace-')))
    outside = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-encrace-out-')))
    env.RECORDINGS_DIR = dir
    _setAdvisoryLockBypassForTests(true)
    await acquireRecordingManagerLock()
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
    env.ENCODE_CONCURRENCY = 1
    env.AUTH_MODE = 'disabled'
  })

  afterEach(async () => {
    release?.()
    _setSwapTransactionForTests(null)
    await _resetEncodeQueueForTests()
    unbindStream?.()
    unbindStream = null
    await cleanup()
  })

  afterAll(async () => {
    _setEncodeRunnerDepsForTests(null)
    await prisma.encodeProfile.deleteMany({ where: { name: { startsWith: PREFIX } } })
    env.RECORDINGS_DIR = originalDir
    env.AUTH_MODE = originalAuthMode
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  test('#3 lost commit ack: committed swap keeps its output and completes', async () => {
    _setSwapTransactionForTests(async (fn) => {
      await prisma.$transaction(fn)
      throw new Error('connection reset after COMMIT')
    })
    const r = await makeRecording({ thumb: true, ext: '.mp4' })
    const j = await prisma.encodeJob.create({ data: { recordingId: r.id, profileId } })
    startEncodeQueue()
    await waitFor(
      async () => (await job(j.id)).status === 'completed' && _encodeQueueStateForTests().running.length === 0
    )
    expect((await rec(r.id)).filePath).toBe(encOf(r, j.id))
    expect(await exists(encOf(r, j.id))).toBe(true)
    expect(await exists(thumbOf(encOf(r, j.id)))).toBe(true)
    expect(await exists(r.filePath as string)).toBe(true)
  })

  test('#3 rollback (FK: profile deleted mid-encode) fails the job instead of stranding it running', async () => {
    installFakes({ gated: true })
    const doomed = await prisma.encodeProfile.create({ data: { name: `${PREFIX}doomed-${randomUUID()}` } })
    const r = await makeRecording({ thumb: true, ext: '.mp4' })
    const j = await prisma.encodeJob.create({ data: { recordingId: r.id, profileId: doomed.id } })
    startEncodeQueue()
    await waitFor(() => started === 1)
    await prisma.encodeProfile.delete({ where: { id: doomed.id } })
    release?.()
    await waitFor(async () => (await job(j.id)).status !== 'running')
    const row = await job(j.id)
    expect(row.status).toBe('failed')
    expect(row.errorReason).toMatch(/^swap_tx_[A-Za-z0-9]+$/)
    expect((await rec(r.id)).filePath).toBe(r.filePath)
    expect(await exists(encOf(r, j.id))).toBe(false)
    expect(await exists(thumbOf(encOf(r, j.id)))).toBe(false)
    expect(await exists(r.filePath as string)).toBe(true)
    expect(await exists(thumbOf(r.filePath as string))).toBe(true)
  })

  test('#8 thumbnail copy never writes through a destination symlink escaping RECORDINGS_DIR', async () => {
    const r = await makeRecording({ thumb: true, ext: '.mp4' })
    const j = await prisma.encodeJob.create({ data: { recordingId: r.id, profileId } })
    const escaped = path.join(outside, 'pwned.jpg')
    await symlink(escaped, thumbOf(encOf(r, j.id)))
    startEncodeQueue()
    await waitFor(async () => (await job(j.id)).status === 'completed')
    expect((await rec(r.id)).filePath).toBe(encOf(r, j.id))
    expect(await exists(escaped)).toBe(false)
  })

  test('#6 idle job is handed back to pending when the server turns busy during the claim', async () => {
    let calls = 0
    // claimNext: allowIdle (1) + pre-claim check (2) idle; the post-claim re-check (3+) sees busy.
    unbindStream = registerStreamHooks({ activeLiveCount: () => (++calls <= 2 ? 0 : 1) })
    const r = await makeRecording()
    const j = await prisma.encodeJob.create({ data: { recordingId: r.id, profileId, timing: 'idle' } })
    startEncodeQueue()
    await waitFor(() => calls >= 3)
    await Bun.sleep(50)
    expect(started).toBe(0)
    expect(_encodeQueueStateForTests().running).toEqual([])
    expect(await job(j.id)).toMatchObject({ status: 'pending', startedAt: null })
  })

  test('#7 explicit cancel after a preempt wins: the job is cancelled, never requeued', async () => {
    installFakes({ gated: true })
    let live = 0
    unbindStream = registerStreamHooks({ activeLiveCount: () => live })
    const r = await makeRecording()
    const j = await prisma.encodeJob.create({ data: { recordingId: r.id, profileId, timing: 'idle' } })
    startEncodeQueue()
    await waitFor(() => started === 1)
    live = 1
    notifyEncodeActivityChanged() // aborts with 'preempted' synchronously
    expect(await cancelRunningEncodeJob(j.id)).toBe(true)
    expect(await job(j.id)).toMatchObject({ status: 'cancelled' })
  })

  test('#7 DELETE returns 409 when the swap commits while the cancel is in flight', async () => {
    const r = await makeRecording()
    const j = await prisma.encodeJob.create({ data: { recordingId: r.id, profileId } })
    let del: Promise<Response> | null = null
    _setSwapTransactionForTests(async (fn) => {
      // The cancel lands after the pre-swap abort check: the transaction still commits.
      del = Promise.resolve(app.request(`/api/encode-jobs/${j.id}`, { method: 'DELETE' }))
      await Bun.sleep(20)
      return prisma.$transaction(fn)
    })
    startEncodeQueue()
    await waitFor(() => del !== null)
    const res = await (del as unknown as Promise<Response>)
    expect(res.status).toBe(409)
    expect((await job(j.id)).status).toBe('completed')
  })

  test('#7 DELETE of a running job returns 204 only once the row is cancelled', async () => {
    installFakes({ gated: true })
    const r = await makeRecording()
    const j = await prisma.encodeJob.create({ data: { recordingId: r.id, profileId } })
    startEncodeQueue()
    await waitFor(() => started === 1)
    expect((await app.request(`/api/encode-jobs/${j.id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await job(j.id)).status).toBe('cancelled')
  })
})

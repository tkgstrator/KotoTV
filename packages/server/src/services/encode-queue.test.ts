// DB-backed encode queue / runner tests. FFmpeg and ffprobe are replaced by in-process fakes.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import type { ProbeSummary } from '@server/lib/ffmpeg-encode'
import { prisma } from '@server/lib/prisma'
import type { RecordingEvent } from '@server/schemas/recording.dto'
import { notifyEncodeActivityChanged } from '@server/services/encode-hooks'
import {
  _encodeQueueStateForTests,
  _resetEncodeQueueForTests,
  cancelEncodeJobsForRecording,
  isServerIdle,
  kickDrain,
  recoverEncodeJobs,
  startEncodeQueue
} from '@server/services/encode-queue'
import { _setEncodeRunnerDepsForTests } from '@server/services/encode-runner'
import { deleteRecordingById } from '@server/services/recording-deletion'
import { subscribeRecordingEvents } from '@server/services/recording-events'
import { _setAdvisoryLockBypassForTests, acquireRecordingManagerLock } from '@server/services/recording-lock'
import { _resetServerSettingsForTests, ENCODE_CONCURRENCY_KEY } from '@server/services/server-settings'
import { registerStreamHooks } from '@server/services/stream-hooks'

const PREFIX = '__test_encq__'
const originalDir = env.RECORDINGS_DIR
const originalConcurrency = env.ENCODE_CONCURRENCY
// These tests drive the limit via env.ENCODE_CONCURRENCY: hide any persisted override for the run.
let savedSetting: { value: string } | null = null
const clearSetting = () => prisma.serverSetting.deleteMany({ where: { key: ENCODE_CONCURRENCY_KEY } })
let dir = ''
let profileId = ''
let events: RecordingEvent[] = []
let unsubscribe = () => {}
let unbindStream: (() => void) | null = null

// --- fakes -----------------------------------------------------------------
type Gate = { release: () => void; promise: Promise<void> }
const gate = (): Gate => {
  let release = () => {}
  const promise = new Promise<void>((r) => {
    release = r
  })
  return { release, promise }
}
let processGate: Gate | null = null
let started = 0
let outputProbe: ProbeSummary = { durationSec: 1800, videoStreams: 1, audioStreams: 1 }

function installFakes() {
  started = 0
  processGate = null
  outputProbe = { durationSec: 1800, videoStreams: 1, audioStreams: 1 }
  _setEncodeRunnerDepsForTests({
    probe: async (p) =>
      p.includes('.encode.') ? outputProbe : { durationSec: 1800, videoStreams: 1, audioStreams: 1 },
    runProcess: async (args, signal, onLine) => {
      started += 1
      const out = args.at(-1) as string
      await writeFile(out, 'encoded-bytes')
      onLine('out_time_us=900000000')
      if (processGate) {
        const g = processGate
        // An abort that landed during writeFile() would never fire a listener added afterwards.
        const aborted = new Promise((r) =>
          signal.aborted ? r(null) : signal.addEventListener('abort', r, { once: true })
        )
        await Promise.race([g.promise, aborted])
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
/** Files on disk belonging to one recording (its stem prefix). */
async function filesOf(rec: { filePath: string | null }): Promise<string[]> {
  const stem = path.basename(rec.filePath as string).replace(/\.(ts|mp4)$/, '')
  return (await readdir(dir)).filter((n) => n.startsWith(stem))
}
const jobStatus = async (id: string) => (await prisma.encodeJob.findUniqueOrThrow({ where: { id } })).status

async function makeRecording(opts: { ext?: string; thumb?: boolean } = {}) {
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

const makeJob = (recordingId: string, data: { timing?: 'immediate' | 'idle'; deleteOriginal?: boolean } = {}) =>
  prisma.encodeJob.create({ data: { recordingId, profileId, ...data } })

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
}

describe('encode queue', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-encq-')))
    env.RECORDINGS_DIR = dir
    _setAdvisoryLockBypassForTests(true)
    await acquireRecordingManagerLock()
    savedSetting = await prisma.serverSetting.findUnique({ where: { key: ENCODE_CONCURRENCY_KEY } })
    await clearSetting()
    _resetServerSettingsForTests()
    await cleanup()
    const p = await prisma.encodeProfile.upsert({
      where: { name: `${PREFIX}profile` },
      update: {},
      create: { name: `${PREFIX}profile` }
    })
    profileId = p.id
  })

  beforeEach(() => {
    installFakes()
    events = []
    unsubscribe = subscribeRecordingEvents((e) => events.push(e))
    env.ENCODE_CONCURRENCY = 1
    _resetServerSettingsForTests()
  })

  afterEach(async () => {
    processGate?.release()
    await _resetEncodeQueueForTests()
    unbindStream?.()
    unbindStream = null
    unsubscribe()
    await cleanup()
  })

  afterAll(async () => {
    _setEncodeRunnerDepsForTests(null)
    await prisma.encodeProfile.deleteMany({ where: { name: { startsWith: PREFIX } } })
    env.RECORDINGS_DIR = originalDir
    env.ENCODE_CONCURRENCY = originalConcurrency
    await clearSetting()
    if (savedSetting) {
      await prisma.serverSetting.create({ data: { key: ENCODE_CONCURRENCY_KEY, value: savedSetting.value } })
    }
    _resetServerSettingsForTests()
    await rm(dir, { recursive: true, force: true })
  })

  test('swap: .ts -> .mp4, keeps original, copies thumbnail, emits SSE', async () => {
    const rec = await makeRecording({ thumb: true })
    const job = await makeJob(rec.id)
    startEncodeQueue()
    await waitFor(async () => (await jobStatus(job.id)) === 'completed')
    const after = await prisma.recording.findUniqueOrThrow({ where: { id: rec.id } })
    expect(after.filePath).toBe(rec.filePath?.replace(/\.ts$/, '.mp4') ?? '')
    expect(after.originalFilePath).toBe(rec.filePath)
    expect(after.encodedProfileId).toBe(profileId)
    expect(await exists(rec.filePath as string)).toBe(true)
    expect(await exists((after.filePath as string).replace(/\.mp4$/, '_thumb.jpg'))).toBe(true)
    const done = await prisma.encodeJob.findUniqueOrThrow({ where: { id: job.id } })
    expect(done).toMatchObject({ progress: 100, tempOutputPath: null, pendingOriginalDeletePaths: [] })
    const types = events.filter((e) => 'recordingId' in e && e.recordingId === rec.id).map((e) => e.type)
    expect(types).toContain('status-changed')
    expect(types).toContain('recording-updated')
    expect(events.some((e) => e.type === 'encode-job-updated' && e.status === 'completed')).toBe(true)
    expect((await filesOf(rec)).some((n) => n.includes('.encode.'))).toBe(false)
  })

  test('deleteOriginal: queued durably while leased, flushed when idle / on boot sweep', async () => {
    let leased = true
    unbindStream = registerStreamHooks({
      invalidateRecordingCacheIfIdle: async (_id, onIdle) => {
        if (leased) return false
        await onIdle()
        return true
      }
    })
    const rec = await makeRecording()
    const job = await makeJob(rec.id, { deleteOriginal: true })
    startEncodeQueue()
    await waitFor(async () => (await jobStatus(job.id)) === 'completed')
    const queued = await prisma.encodeJob.findUniqueOrThrow({ where: { id: job.id } })
    expect(queued.pendingOriginalDeletePaths).toEqual([rec.filePath as string])
    expect(await exists(rec.filePath as string)).toBe(true)
    expect(_encodeQueueStateForTests().pendingFlush).toContain(rec.id)
    leased = false
    await recoverEncodeJobs()
    expect(await exists(rec.filePath as string)).toBe(false)
    expect((await prisma.encodeJob.findUniqueOrThrow({ where: { id: job.id } })).pendingOriginalDeletePaths).toEqual([])
    expect((await prisma.recording.findUniqueOrThrow({ where: { id: rec.id } })).originalFilePath).toBeNull()
  })

  test('collision-free naming for .mp4 sources', async () => {
    const rec = await makeRecording({ ext: '.mp4' })
    const job = await makeJob(rec.id)
    startEncodeQueue()
    await waitFor(async () => (await jobStatus(job.id)) === 'completed')
    const after = await prisma.recording.findUniqueOrThrow({ where: { id: rec.id } })
    expect(after.filePath).toBe((rec.filePath as string).replace(/\.mp4$/, `.enc.${job.id.slice(0, 8)}.mp4`))
  })

  test('invalid output (short duration) fails the job and leaves the recording untouched', async () => {
    outputProbe = { durationSec: 100, videoStreams: 1, audioStreams: 1 }
    const rec = await makeRecording()
    const job = await makeJob(rec.id)
    startEncodeQueue()
    await waitFor(async () => (await jobStatus(job.id)) === 'failed')
    expect((await prisma.encodeJob.findUniqueOrThrow({ where: { id: job.id } })).errorReason).toBe(
      'output_duration_short'
    )
    expect((await prisma.recording.findUniqueOrThrow({ where: { id: rec.id } })).filePath).toBe(rec.filePath)
    expect(await filesOf(rec)).toEqual([path.basename(rec.filePath as string)])
  })

  test('missing output audio fails when the source had audio', async () => {
    outputProbe = { durationSec: 1800, videoStreams: 1, audioStreams: 0 }
    const rec = await makeRecording()
    const job = await makeJob(rec.id)
    startEncodeQueue()
    await waitFor(async () => (await jobStatus(job.id)) === 'failed')
    expect((await prisma.encodeJob.findUniqueOrThrow({ where: { id: job.id } })).errorReason).toBe(
      'output_audio_missing'
    )
  })

  test('single-flight drain honours ENCODE_CONCURRENCY under concurrent kicks', async () => {
    env.ENCODE_CONCURRENCY = 2
    processGate = gate()
    const jobs: Array<{ id: string }> = []
    for (let i = 0; i < 4; i++) jobs.push(await makeJob((await makeRecording()).id))
    startEncodeQueue()
    await Promise.all([kickDrain(), kickDrain(), kickDrain(), kickDrain()])
    await waitFor(() => started === 2)
    await Bun.sleep(50)
    expect(_encodeQueueStateForTests().running.length).toBe(2)
    expect(await prisma.encodeJob.count({ where: { id: { in: jobs.map((j) => j.id) }, status: 'running' } })).toBe(2)
    processGate.release()
    processGate = null
    await waitFor(
      async () =>
        (await prisma.encodeJob.count({ where: { id: { in: jobs.map((j) => j.id) }, status: 'completed' } })) === 4
    )
  })

  test('idle jobs wait for an idle server and are preempted back to pending', async () => {
    let live = 1
    unbindStream = registerStreamHooks({ activeLiveCount: () => live })
    expect(isServerIdle()).toBe(false)
    processGate = gate()
    const rec = await makeRecording()
    const job = await makeJob(rec.id, { timing: 'idle' })
    startEncodeQueue()
    await kickDrain()
    expect(await jobStatus(job.id)).toBe('pending')
    live = 0
    notifyEncodeActivityChanged()
    await waitFor(async () => (await jobStatus(job.id)) === 'running' && started === 1)
    live = 1
    notifyEncodeActivityChanged()
    await waitFor(async () => (await jobStatus(job.id)) === 'pending')
    const row = await prisma.encodeJob.findUniqueOrThrow({ where: { id: job.id } })
    expect(row).toMatchObject({ progress: 0, tempOutputPath: null, startedAt: null })
    expect(await filesOf(rec)).toEqual([path.basename(rec.filePath as string)])
  })

  test('cancelEncodeJobsForRecording aborts and awaits the running job', async () => {
    processGate = gate()
    const rec = await makeRecording()
    const job = await makeJob(rec.id)
    startEncodeQueue()
    await waitFor(() => started === 1)
    await cancelEncodeJobsForRecording(rec.id)
    expect(await jobStatus(job.id)).toBe('cancelled')
    expect(_encodeQueueStateForTests().running).toEqual([])
    expect((await prisma.recording.findUniqueOrThrow({ where: { id: rec.id } })).filePath).toBe(rec.filePath)
    // Tombstoned: a new pending job for the same recording is not claimed.
    const again = await makeJob(rec.id)
    await kickDrain()
    expect(await jobStatus(again.id)).toBe('pending')
  })

  test('swap CAS: source path changed mid-encode cancels and removes the output', async () => {
    processGate = gate()
    const rec = await makeRecording()
    const job = await makeJob(rec.id)
    startEncodeQueue()
    await waitFor(() => started === 1)
    const other = path.join(dir, `${PREFIX}other.ts`)
    await writeFile(other, 'x')
    await prisma.recording.update({ where: { id: rec.id }, data: { filePath: other } })
    processGate.release()
    await waitFor(async () => (await jobStatus(job.id)) === 'cancelled')
    expect((await prisma.encodeJob.findUniqueOrThrow({ where: { id: job.id } })).errorReason).toBe('source_changed')
    expect((await prisma.recording.findUniqueOrThrow({ where: { id: rec.id } })).filePath).toBe(other)
    expect(await exists((rec.filePath as string).replace(/\.ts$/, '.mp4'))).toBe(false)
  })

  test('recording deletion cancels the encode and removes media, original and thumbnails', async () => {
    const rec = await makeRecording({ thumb: true })
    const job = await makeJob(rec.id)
    startEncodeQueue()
    await waitFor(async () => (await jobStatus(job.id)) === 'completed')
    const encoded = (await prisma.recording.findUniqueOrThrow({ where: { id: rec.id } })).filePath as string
    processGate = gate()
    await prisma.encodeJob.create({ data: { recordingId: rec.id, profileId } })
    await kickDrain()
    await waitFor(() => started === 2)
    expect(await deleteRecordingById(rec.id)).toBe('deleted')
    expect(await prisma.encodeJob.count({ where: { recordingId: rec.id } })).toBe(0)
    for (const p of [rec.filePath as string, encoded, encoded.replace(/\.mp4$/, '_thumb.jpg')]) {
      expect(await exists(p)).toBe(false)
    }
    expect(await filesOf(rec)).toEqual([])
  })

  test('recoverEncodeJobs requeues interrupted jobs and fails those without a source', async () => {
    const rec = await makeRecording()
    const tmp = path.join(dir, `${PREFIX}x.encode.deadbeef.tmp.mp4`)
    await writeFile(tmp, 'partial')
    const ok = await prisma.encodeJob.create({
      data: { recordingId: rec.id, profileId, status: 'running', tempOutputPath: tmp, startedAt: new Date() }
    })
    const gone = await makeRecording()
    await rm(gone.filePath as string)
    const bad = await prisma.encodeJob.create({ data: { recordingId: gone.id, profileId, status: 'running' } })
    await recoverEncodeJobs()
    expect(await prisma.encodeJob.findUniqueOrThrow({ where: { id: ok.id } })).toMatchObject({
      status: 'pending',
      tempOutputPath: null,
      startedAt: null
    })
    expect(await prisma.encodeJob.findUniqueOrThrow({ where: { id: bad.id } })).toMatchObject({
      status: 'failed',
      errorReason: 'source_missing'
    })
    expect(await exists(tmp)).toBe(false)
  })
})

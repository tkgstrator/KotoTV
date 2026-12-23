// End-to-end handling of a completed .mkv recording: download, VOD start, encode swap naming,
// pending original deletes and record deletion.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { fallbackFinalOutputPath } from '@server/lib/ffmpeg-encode'
import { prisma } from '@server/lib/prisma'
import { sweepPendingOriginalDeletes } from '@server/services/encode-pending-deletes'
import { commitSwap } from '@server/services/encode-swap'
import { deleteRecordingById } from '@server/services/recording-deletion'
import {
  _setAdvisoryLockBypassForTests,
  acquireRecordingManagerLock,
  getLeaderGeneration,
  releaseRecordingManagerLock
} from '@server/services/recording-lock'
import { _setBootDepsForTests } from '@server/services/stream-boot'
import { _resetStreamManagerForTests } from '@server/services/stream-manager'

const PREFIX = '__test_mkv__'
const originalDir = env.RECORDINGS_DIR
const originalAuthMode = env.AUTH_MODE
let dir = ''
let profileId = ''

const file = async (name: string, content = 'x') => {
  const p = path.join(dir, name)
  await writeFile(p, content)
  return p
}
const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false
  )

async function makeRecording(filePath: string, originalFilePath: string | null = null) {
  const schedule = await prisma.recordingSchedule.create({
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
      scheduleId: schedule.id,
      channelId: '1',
      title: `${PREFIX}rec`,
      startedAt: new Date(),
      filePath,
      originalFilePath,
      status: 'completed'
    }
  })
}

/** Run the swap commit for a fresh running job; `occupyFallback` pre-creates its collision name. */
async function swap(source: string, temp: string, preferredFinal: string, occupyFallback = false) {
  const row = await makeRecording(source)
  const job = await prisma.encodeJob.create({ data: { recordingId: row.id, profileId, status: 'running' } })
  const fallback = fallbackFinalOutputPath(source, job.id).replace(/\.(mp4|mkv)$/, '.mkv')
  if (occupyFallback) await writeFile(fallback, 'also taken')
  let tempReleased = false
  _setAdvisoryLockBypassForTests(true)
  await acquireRecordingManagerLock()
  try {
    const outcome = await commitSwap({
      entry: {
        jobId: job.id,
        recordingId: row.id,
        timing: 'immediate',
        claimGen: getLeaderGeneration(),
        controller: new AbortController(),
        abortReason: null,
        promise: Promise.resolve()
      },
      deps: { isTombstoned: () => false, afterSwap: async () => {} },
      deleteOriginal: false,
      profileId,
      sourceDbPath: source,
      safeInputPath: source,
      tempPath: temp,
      preferredFinal,
      originalSizeBytes: 6,
      encodedSizeBytes: 7,
      onRenamed: () => {
        tempReleased = true
      }
    })
    const saved = await prisma.recording.findUniqueOrThrow({ where: { id: row.id } })
    return { outcome, filePath: saved.filePath, fallback, tempReleased }
  } finally {
    await releaseRecordingManagerLock()
    _setAdvisoryLockBypassForTests(false)
  }
}

describe('mkv recordings', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-mkv-route-')))
    env.RECORDINGS_DIR = dir
    env.AUTH_MODE = 'disabled'
    profileId = (
      await prisma.encodeProfile.upsert({
        where: { name: `${PREFIX}profile` },
        update: {},
        create: { name: `${PREFIX}profile` }
      })
    ).id
  })

  afterEach(async () => {
    await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
    await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
  })

  afterAll(async () => {
    await prisma.encodeProfile.deleteMany({ where: { name: { startsWith: PREFIX } } })
    env.RECORDINGS_DIR = originalDir
    env.AUTH_MODE = originalAuthMode
    await rm(dir, { recursive: true, force: true })
  })

  test('download is served as video/x-matroska with an .mkv filename', async () => {
    const row = await makeRecording(await file('download.mkv', 'matroska'))
    const res = await app.request(`/api/recordings/${row.id}/file`)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('video/x-matroska')
    expect(res.headers.get('Content-Disposition')).toContain('filename="recording.mkv"')
    expect(await res.text()).toBe('matroska')
  })

  test('an unlisted extension is neither downloadable nor playable', async () => {
    const row = await makeRecording(await file('other.webm'))
    expect((await app.request(`/api/recordings/${row.id}/file`)).status).toBe(404)
    const stream = await app.request(`/api/streams/recording/${row.id}`, { method: 'POST' })
    expect(stream.status).toBe(404)
    expect(((await stream.json()) as { error: { code: string } }).error.code).toBe('RECORDING_FILE_NOT_FOUND')
  })

  test('a completed .mkv starts VOD playback from that file', async () => {
    const source = await file('play.mkv', 'matroska')
    const row = await makeRecording(source)
    const inputs: string[] = []
    _setBootDepsForTests({
      startFileTranscoder: (opts) => {
        inputs.push(opts.args[opts.args.indexOf('-i') + 1] ?? '')
        return {
          abort: async () => {},
          exited: new Promise<number>(() => {}),
          hasExited: () => false,
          getExitCode: () => null,
          waitForPlaylist: async () => {},
          getStats: () => ({ frame: 0, fps: 0, bitrateKbps: 0, droppedFrames: 0, updatedAt: 0 })
        }
      }
    })
    try {
      const res = await app.request(`/api/streams/recording/${row.id}`, { method: 'POST' })
      expect(res.status).toBe(201)
      expect(inputs).toEqual([source])
    } finally {
      await _resetStreamManagerForTests()
      _setBootDepsForTests(null)
    }
  })

  test('encode swap publishes under the preferred name and releases the temp', async () => {
    const source = await file('free.ts', 'source')
    const temp = await file('free.encode.0a1b2c3d.tmp.mkv', 'encoded')
    const preferred = path.join(dir, 'free.mkv')
    const result = await swap(source, temp, preferred)
    expect(result.outcome.kind).toBe('completed')
    expect(result.filePath).toBe(preferred)
    expect(await readFile(preferred, 'utf8')).toBe('encoded')
    expect(await exists(temp)).toBe(false)
    expect(result.tempReleased).toBe(true)
  })

  test('encode swap never overwrites: a taken name falls back and stays .mkv', async () => {
    const source = await file('swap.ts', 'source')
    const taken = await file('swap.mkv', 'taken')
    const temp = await file('swap.encode.0a1b2c3d.tmp.mkv', 'encoded')
    const result = await swap(source, temp, taken)
    expect(result.outcome.kind).toBe('completed')
    expect(result.filePath).toBe(result.fallback)
    expect(await readFile(result.fallback, 'utf8')).toBe('encoded')
    expect(await readFile(taken, 'utf8')).toBe('taken')
    expect(await exists(temp)).toBe(false)
  })

  test('encode swap fails closed when the preferred and fallback names are taken', async () => {
    const source = await file('full.ts', 'source')
    const temp = await file('full.encode.0a1b2c3d.tmp.mkv', 'encoded')
    const preferred = await file('full.mkv', 'taken')
    const result = await swap(source, temp, preferred, true)
    expect(result.outcome).toEqual({ kind: 'failed', reason: 'output_exists' })
    expect(result.filePath).toBe(source)
    expect(await readFile(preferred, 'utf8')).toBe('taken')
    expect(await readFile(result.fallback, 'utf8')).toBe('also taken')
    // The runner still owns the temp output and removes it.
    expect(result.tempReleased).toBe(false)
    expect(await exists(temp)).toBe(true)
  })

  test('encode swap fails closed when publishing fails for any other reason', async () => {
    const source = await file('gone.ts', 'source')
    const preferred = path.join(dir, 'gone.mkv')
    const result = await swap(source, path.join(dir, 'gone.encode.0a1b2c3d.tmp.mkv'), preferred)
    expect(result.outcome).toEqual({ kind: 'failed', reason: 'publish_ENOENT' })
    expect(result.filePath).toBe(source)
    expect(await exists(preferred)).toBe(false)
  })

  test('a queued original .mkv and its thumbnail are deleted', async () => {
    const current = await file('current.mp4')
    const old = await file('old.mkv')
    const oldThumb = await file('old_thumb.jpg')
    const row = await makeRecording(current)
    await prisma.encodeJob.create({
      data: { recordingId: row.id, profileId, status: 'completed', pendingOriginalDeletePaths: [old] }
    })
    expect(await sweepPendingOriginalDeletes(row.id)).toBe(true)
    expect(await exists(old)).toBe(false)
    expect(await exists(oldThumb)).toBe(false)
    expect(await exists(current)).toBe(true)
  })

  test('deleting a recording removes its .mkv, temp .mkv, original and thumbnail', async () => {
    const current = await file('delete.mkv')
    const original = await file('delete.ts')
    const temp = await file('delete.encode.0a1b2c3d.tmp.mkv')
    const thumb = await file('delete_thumb.jpg')
    const row = await makeRecording(current, original)
    await prisma.encodeJob.create({
      data: { recordingId: row.id, profileId, status: 'failed', tempOutputPath: temp }
    })
    expect(await deleteRecordingById(row.id)).toBe('deleted')
    for (const p of [current, original, temp, thumb]) expect(await exists(p)).toBe(false)
  })
})

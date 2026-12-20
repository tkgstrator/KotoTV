// Regression tests for durable original deletion (review finding #8): transient filesystem errors
// must keep entries in `pendingOriginalDeletePaths` for retry; only resolved entries are dropped.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resolveSafeRecordingPath, resolveSafeRecordingPathChecked } from '@server/lib/recording-files'
import { _encodeQueueStateForTests, flushPendingOriginalDeletes } from '@server/services/encode-queue'

const PREFIX = '__test_encdel__'
const originalDir = env.RECORDINGS_DIR
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
let dir = ''
let locked = ''
let profileId = ''

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false
  )

async function makeRecording(filePath: string) {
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
      status: 'completed'
    }
  })
}

describe('durable pending original deletes', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-encdel-')))
    env.RECORDINGS_DIR = dir
    profileId = (
      await prisma.encodeProfile.upsert({
        where: { name: `${PREFIX}profile` },
        update: {},
        create: { name: `${PREFIX}profile` }
      })
    ).id
  })

  afterEach(async () => {
    if (locked) await chmod(locked, 0o755).catch(() => {})
    locked = ''
    await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
    await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
  })

  afterAll(async () => {
    await prisma.encodeProfile.deleteMany({ where: { name: { startsWith: PREFIX } } })
    env.RECORDINGS_DIR = originalDir
    await rm(dir, { recursive: true, force: true })
  })

  test('resolveSafeRecordingPathChecked distinguishes ok / missing / unsafe / io_error', async () => {
    const file = path.join(dir, `${PREFIX}ok.ts`)
    await writeFile(file, 'x')
    expect(await resolveSafeRecordingPathChecked(file)).toEqual({ status: 'ok', path: file })
    expect(await resolveSafeRecordingPath(file)).toBe(file)
    expect(await resolveSafeRecordingPathChecked(path.join(dir, 'nope.ts'))).toEqual({ status: 'missing' })
    expect(await resolveSafeRecordingPathChecked(tmpdir())).toEqual({ status: 'unsafe' })
    expect(await resolveSafeRecordingPathChecked(file, { allowedExts: /\.mp4$/ })).toEqual({ status: 'unsafe' })
    if (isRoot) return
    locked = path.join(dir, `${PREFIX}locked`)
    await mkdir(locked)
    await writeFile(path.join(locked, 'a.ts'), 'x')
    await chmod(locked, 0o000)
    const res = await resolveSafeRecordingPathChecked(path.join(locked, 'a.ts'))
    expect(res).toEqual({ status: 'io_error', code: 'EACCES' })
    expect(await resolveSafeRecordingPath(path.join(locked, 'a.ts'))).toBeNull()
  })

  test('transient I/O errors keep the entry durable; resolved entries are dropped', async () => {
    const current = path.join(dir, `${PREFIX}${randomUUID()}.mp4`)
    await writeFile(current, 'encoded')
    const r = await makeRecording(current)
    const gone = path.join(dir, `${PREFIX}gone.ts`)
    const deletable = path.join(dir, `${PREFIX}${randomUUID()}.ts`)
    await writeFile(deletable, 'orig')
    locked = path.join(dir, `${PREFIX}locked-${randomUUID()}`)
    await mkdir(locked)
    const stuck = path.join(locked, 'orig.ts')
    await writeFile(stuck, 'orig')
    const outsidePath = path.join(tmpdir(), `${PREFIX}outside.ts`)
    const j = await prisma.encodeJob.create({
      data: {
        recordingId: r.id,
        profileId,
        status: 'completed',
        pendingOriginalDeletePaths: [gone, deletable, stuck, outsidePath, current]
      }
    })
    if (!isRoot) await chmod(locked, 0o000)

    const first = await flushPendingOriginalDeletes(r.id)
    const after = (await prisma.encodeJob.findUniqueOrThrow({ where: { id: j.id } })).pendingOriginalDeletePaths
    expect(await exists(deletable)).toBe(false)
    expect(await exists(current)).toBe(true)
    if (!isRoot) {
      expect(first).toBe(false)
      expect(after).toEqual([stuck])
      expect(_encodeQueueStateForTests().pendingFlush).toContain(r.id)
      await chmod(locked, 0o755)
    }

    expect(await flushPendingOriginalDeletes(r.id)).toBe(true)
    expect((await prisma.encodeJob.findUniqueOrThrow({ where: { id: j.id } })).pendingOriginalDeletePaths).toEqual([])
    expect(await exists(stuck)).toBe(false)
    expect(_encodeQueueStateForTests().pendingFlush).not.toContain(r.id)
  })
})

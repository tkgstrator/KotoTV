import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { setupAdminSession } from '@server/routes/admin-session.fixture'
import { ASS_CUES, HAS_FFMPEG, writeSubtitledMkv } from '@server/routes/subtitle-media.fixture'

const TITLE = `__test_subtitles__${randomUUID()}`
const originalRecordingsDir = env.RECORDINGS_DIR
const request = setupAdminSession()
let root = ''
let mkvId = ''

async function createRecording(
  data: { filePath?: string; tempFilePath?: string },
  status: 'completed' | 'recording' | 'failed' = 'completed'
): Promise<string> {
  const startedAt = new Date(Date.now() - 3_600_000)
  const schedule = await prisma.recordingSchedule.create({
    data: { channelId: '1024', programId: randomUUID(), title: TITLE, startAt: startedAt, endAt: new Date(), status }
  })
  const row = await prisma.recording.create({
    data: { scheduleId: schedule.id, channelId: '1024', title: TITLE, startedAt, status, ...data }
  })
  return row.id
}

const getSubtitles = (id: string, suffix = '') => request(`/api/recordings/${id}/subtitles${suffix}`)

async function expectError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status)
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code)
}

describe('GET /api/recordings/:id/subtitles', () => {
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-subs-route-')))
    env.RECORDINGS_DIR = path.join(root, 'recordings')
    const file = path.join(env.RECORDINGS_DIR, 'show.mkv')
    await Bun.write(file, '') // creates the directory
    if (HAS_FFMPEG) await writeSubtitledMkv(file)
    mkvId = await createRecording({ filePath: file })
  })

  afterAll(async () => {
    await prisma.recording.deleteMany({ where: { title: TITLE } })
    await prisma.recordingSchedule.deleteMany({ where: { title: TITLE } })
    env.RECORDINGS_DIR = originalRecordingsDir
    await rm(root, { recursive: true, force: true })
  })

  test('requires authentication', async () => {
    for (const suffix of ['', '/0']) {
      expect((await app.request(`/api/recordings/${mkvId}/subtitles${suffix}`)).status).toBe(401)
    }
  })

  test.skipIf(!HAS_FFMPEG)('lists tracks and returns plain-text cues', async () => {
    const list = await getSubtitles(mkvId)
    expect(list.status).toBe(200)
    expect(list.headers.get('Cache-Control')).toBe('private, max-age=60')
    expect(await list.json()).toEqual({
      tracks: [
        { index: 0, language: 'jpn', title: '字幕' },
        { index: 1, language: 'eng', title: null }
      ]
    })
    const cues = await getSubtitles(mkvId, '/0')
    expect(cues.status).toBe(200)
    expect(await cues.json()).toEqual({ cues: ASS_CUES })
    await expectError(await getSubtitles(mkvId, '/2'), 422, 'INVALID_SUBTITLE_TRACK')
  })

  test('rejects malformed ids and indices', async () => {
    for (const bad of ['-1', '1.5', 'abc', '0x1', '1e2', '9999', '0%3F']) {
      expect((await getSubtitles(mkvId, `/${bad}`)).status).toBe(400)
    }
    expect((await getSubtitles('not-a-uuid')).status).toBe(400)
  })

  test('.mp4, .ts and in-progress recordings have no tracks', async () => {
    const at = async (name: string) => {
      const file = path.join(env.RECORDINGS_DIR, name)
      await writeFile(file, 'x')
      return file
    }
    const ids = [
      await createRecording({ filePath: await at('old.mp4') }),
      await createRecording({ filePath: await at('old.ts') }),
      await createRecording({ tempFilePath: await at('live.tmp.ts') }, 'recording')
    ]
    for (const id of ids) {
      const res = await getSubtitles(id)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ tracks: [] })
      await expectError(await getSubtitles(id, '/0'), 422, 'INVALID_SUBTITLE_TRACK')
    }
  })

  test('unknown, failed, missing and out-of-root recordings', async () => {
    await expectError(await getSubtitles(randomUUID()), 404, 'RECORDING_NOT_FOUND')
    await expectError(await getSubtitles(await createRecording({}, 'failed')), 422, 'RECORDING_FILE_MISSING')

    const missing = await createRecording({ filePath: path.join(env.RECORDINGS_DIR, 'gone.mkv') })
    await expectError(await getSubtitles(missing), 422, 'RECORDING_FILE_MISSING')

    const outside = path.join(root, 'outside.mkv')
    await writeFile(outside, 'x')
    const escaped = await createRecording({ filePath: path.join(env.RECORDINGS_DIR, '..', 'outside.mkv') })
    for (const suffix of ['', '/0']) {
      await expectError(await getSubtitles(escaped, suffix), 422, 'RECORDING_FILE_MISSING')
    }
  })

  test('an unreadable MKV is a retryable probe failure', async () => {
    const file = path.join(env.RECORDINGS_DIR, 'corrupt.mkv')
    await writeFile(file, 'garbage')
    const res = await getSubtitles(await createRecording({ filePath: file }))
    expect(res.headers.get('Retry-After')).toBe('5')
    await expectError(res, 503, 'PROBE_FAILED')
  })
})

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { createInMemoryAuthStore } from '@server/routes/auth.test'
import { setAuthStoreForTests } from '@server/services/auth-store'
import {
  _resetThumbnailServiceForTests,
  _setThumbnailDepsForTests,
  type ThumbnailProcess
} from '@server/services/recording-thumbnail'

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])
const TITLE_PREFIX = '__test_thumb_route__'

/** Fake ffmpeg: writes a JPEG to the output path (last arg) after `delayMs`. */
function fakeSpawn(delayMs = 0) {
  const calls: string[][] = []
  const spawn = (cmd: string[]): ThumbnailProcess => {
    calls.push(cmd)
    let settle: (code: number) => void = () => {}
    const exited = new Promise<number>((resolve) => {
      settle = resolve
    })
    const timer = setTimeout(async () => {
      await writeFile(cmd.at(-1) as string, JPEG_BYTES)
      settle(0)
    }, delayMs)
    return {
      exited,
      stderr: null,
      kill: () => {
        clearTimeout(timer)
        settle(143)
      }
    }
  }
  return { spawn, calls }
}

const originalRecordingsDir = env.RECORDINGS_DIR
const originalAuthMode = env.AUTH_MODE
let recDir = ''
let token = ''

async function createRecording(name: string, opts?: { withSource?: boolean; status?: 'completed' | 'failed' }) {
  const filePath = path.join(recDir, `${name}.ts`)
  if (opts?.withSource !== false) await writeFile(filePath, new Uint8Array([0x47, 1, 2, 3]))
  const schedule = await prisma.recordingSchedule.create({
    data: {
      channelId: '1024',
      programId: randomUUID(),
      title: `${TITLE_PREFIX}${name}`,
      startAt: new Date(Date.now() - 3_600_000),
      endAt: new Date(Date.now() - 60_000),
      status: 'completed'
    }
  })
  return prisma.recording.create({
    data: {
      scheduleId: schedule.id,
      channelId: '1024',
      title: `${TITLE_PREFIX}${name}`,
      startedAt: new Date(Date.now() - 3_600_000),
      endedAt: new Date(Date.now() - 60_000),
      filePath,
      durationSec: 2,
      status: opts?.status ?? 'completed'
    }
  })
}

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: TITLE_PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: TITLE_PREFIX } } })
}

function getThumb(id: string, auth = true) {
  return app.request(`/api/recordings/${id}/thumbnail`, {
    headers: auth ? { Authorization: `Bearer ${token}` } : {}
  })
}

describe('GET /api/recordings/:id/thumbnail', () => {
  beforeAll(async () => {
    recDir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-thumb-route-')))
    env.RECORDINGS_DIR = recDir
    // Pin auth on regardless of the suite-wide AUTH_MODE so the 401 / Bearer paths are exercised.
    env.AUTH_MODE = 'auto'
  })

  beforeEach(async () => {
    _resetThumbnailServiceForTests()
    resetRateLimitsForTests()
    setAuthStoreForTests(createInMemoryAuthStore())
    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-123' })
    })
    token = ((await setupRes.json()) as { token: string }).token
    await cleanup()
  })

  afterEach(() => {
    _resetThumbnailServiceForTests()
  })

  afterAll(async () => {
    await cleanup()
    setAuthStoreForTests(null)
    env.RECORDINGS_DIR = originalRecordingsDir
    env.AUTH_MODE = originalAuthMode
    await rm(recDir, { recursive: true, force: true })
  })

  test('401 without credentials once auth is enabled', async () => {
    const row = await createRecording('unauth')
    await writeFile(path.join(recDir, 'unauth_thumb.jpg'), JPEG_BYTES)
    const res = await getThumb(row.id, false)
    expect(res.status).toBe(401)
  })

  test('200 serves an existing thumbnail with cache headers', async () => {
    const row = await createRecording('existing')
    await writeFile(path.join(recDir, 'existing_thumb.jpg'), JPEG_BYTES)
    const { spawn, calls } = fakeSpawn()
    _setThumbnailDepsForTests({ spawn })

    const res = await getThumb(row.id)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('content-length')).toBe(String(JPEG_BYTES.byteLength))
    expect(res.headers.get('cache-control')).toBe('private, max-age=86400')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG_BYTES)
    expect(calls).toHaveLength(0)
  })

  test('200 generates the thumbnail on demand and persists a versioned URL', async () => {
    const row = await createRecording('ondemand')
    const { spawn, calls } = fakeSpawn()
    _setThumbnailDepsForTests({ spawn })

    const res = await getThumb(row.id)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG_BYTES)
    expect(calls).toHaveLength(1)

    const updated = await prisma.recording.findUnique({ where: { id: row.id } })
    expect(updated?.thumbnailUrl).toMatch(new RegExp(`^/api/recordings/${row.id}/thumbnail\\?v=\\d+$`))
    expect((await readdir(recDir)).filter((n) => n.endsWith('.tmp.jpg'))).toEqual([])
  })

  test('503 with Retry-After when generation exceeds the wait budget, then completes in background', async () => {
    const row = await createRecording('slow')
    const { spawn } = fakeSpawn(5_500)
    _setThumbnailDepsForTests({ spawn })

    const res = await getThumb(row.id)
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('5')

    // Background job is not aborted by the timeout.
    for (let i = 0; i < 40; i++) {
      const updated = await prisma.recording.findUnique({ where: { id: row.id } })
      if (updated?.thumbnailUrl) break
      await Bun.sleep(50)
    }
    const after = await getThumb(row.id)
    expect(after.status).toBe(200)
  }, 15_000)

  test('404 when the source file is missing', async () => {
    const row = await createRecording('missing', { withSource: false })
    const { spawn, calls } = fakeSpawn()
    _setThumbnailDepsForTests({ spawn })
    const res = await getThumb(row.id)
    expect(res.status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  test('404 for non-completed recordings without a thumbnail', async () => {
    const row = await createRecording('failed', { status: 'failed' })
    const { spawn, calls } = fakeSpawn()
    _setThumbnailDepsForTests({ spawn })
    const res = await getThumb(row.id)
    expect(res.status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  test('404 for unknown recording id', async () => {
    const res = await getThumb(randomUUID())
    expect(res.status).toBe(404)
  })
})

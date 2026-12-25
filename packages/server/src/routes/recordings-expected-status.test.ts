// DB-backed tests for the `expectedStatus` guard on DELETE /api/recordings/:scheduleId.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resetRateLimitsForTests } from '@server/lib/rate-limit'
import { createInMemoryAuthStore } from '@server/routes/auth.test'
import { setAuthStoreForTests } from '@server/services/auth-store'
import * as recordingManager from '@server/services/recording-manager'
import * as ruleMatcher from '@server/services/rule-matcher'

const PREFIX = '__test_rec_expected__'
const CH = '9992001'
const MIN = 60_000
const originalAuthMode = env.AUTH_MODE
let token = ''
let stopSpy: ReturnType<typeof spyOn<typeof recordingManager, 'stopActiveRecording'>>

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
}

function schedule(status: 'pending' | 'recording' = 'pending') {
  const startAt = new Date(Date.now() + (status === 'pending' ? 60 : -5) * MIN)
  return prisma.recordingSchedule.create({
    data: {
      channelId: CH,
      programId: `${PREFIX}${randomUUID()}`,
      title: `${PREFIX}sched`,
      startAt,
      endAt: new Date(startAt.getTime() + 30 * MIN),
      status
    }
  })
}

function liveRecording(scheduleId: string) {
  return prisma.recording.create({
    data: { scheduleId, channelId: CH, title: `${PREFIX}rec`, startedAt: new Date(), status: 'recording' }
  })
}

const del = (id: string, query = '') =>
  app.request(`/api/recordings/${id}${query}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } })

const scheduleStatus = async (id: string) => (await prisma.recordingSchedule.findUnique({ where: { id } }))?.status

const errorText = async (res: Response) => JSON.stringify(await res.json())

describe('DELETE /api/recordings/:scheduleId?expectedStatus', () => {
  beforeAll(() => {
    env.AUTH_MODE = 'auto'
  })

  beforeEach(async () => {
    resetRateLimitsForTests()
    setAuthStoreForTests(createInMemoryAuthStore())
    await cleanup()
    const setup = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'admin-password-123' })
    })
    token = ((await setup.json()) as { token: string }).token
    // Calls through: the spy only observes whether the route tried to stop a recording.
    stopSpy = spyOn(recordingManager, 'stopActiveRecording')
  })

  afterEach(() => {
    stopSpy.mockRestore()
  })

  afterAll(async () => {
    await cleanup()
    setAuthStoreForTests(null)
    env.AUTH_MODE = originalAuthMode
  })

  test('pending on a pending schedule -> 204 cancelled', async () => {
    const s = await schedule()
    expect((await del(s.id, '?expectedStatus=pending')).status).toBe(204)
    expect(await prisma.recordingSchedule.findUnique({ where: { id: s.id } })).toMatchObject({
      status: 'cancelled',
      failureReason: null
    })
    expect(stopSpy).not.toHaveBeenCalled()
  })

  test('pending on a recording schedule -> 409 and the recording keeps running', async () => {
    const s = await schedule('recording')
    const rec = await liveRecording(s.id)
    const res = await del(s.id, '?expectedStatus=pending')
    expect(res.status).toBe(409)
    expect(await errorText(res)).toContain("schedule status is 'recording', expected 'pending'")
    expect(stopSpy).not.toHaveBeenCalled()
    expect(await scheduleStatus(s.id)).toBe('recording')
    expect((await prisma.recording.findUnique({ where: { id: rec.id } }))?.status).toBe('recording')
  })

  test.each([
    'recording',
    'pending'
  ] as const)('pending losing the atomic cancel race (re-read: %s) -> 409 without stopping', async (reread) => {
    const s = await schedule()
    const updateMany = prisma.recordingSchedule.updateMany.bind(prisma.recordingSchedule)
    const raceSpy = spyOn(prisma.recordingSchedule, 'updateMany').mockImplementationOnce((async () => {
      // The manager claims the row between the route's read and its conditional cancel.
      // `pending` again covers a claim the manager reverted before the route re-read the row.
      await updateMany({ where: { id: s.id }, data: { status: reread } })
      return { count: 0 }
    }) as never)
    try {
      const res = await del(s.id, '?expectedStatus=pending')
      expect(res.status).toBe(409)
      expect(await errorText(res)).toContain(`schedule status is '${reread}', expected 'pending'`)
      expect(stopSpy).not.toHaveBeenCalled()
      expect(await scheduleStatus(s.id)).toBe(reread)
    } finally {
      raceSpy.mockRestore()
    }
  })

  test('recording on a pending schedule -> 409 and not cancelled', async () => {
    const s = await schedule()
    const res = await del(s.id, '?expectedStatus=recording')
    expect(res.status).toBe(409)
    expect(await errorText(res)).toContain("schedule status is 'pending', expected 'recording'")
    expect(await scheduleStatus(s.id)).toBe('pending')
    expect(stopSpy).not.toHaveBeenCalled()
  })

  test('recording on a recording schedule -> 204 stopped', async () => {
    const s = await schedule('recording')
    await liveRecording(s.id)
    expect((await del(s.id, '?expectedStatus=recording')).status).toBe(204)
    expect(stopSpy).toHaveBeenCalledTimes(1)
    expect(await scheduleStatus(s.id)).toBe('cancelled')
  })

  test('recording whose stop fails -> 409 before the tuner slot is freed', async () => {
    const s = await schedule('recording')
    stopSpy.mockResolvedValueOnce(false)
    const resolveSpy = spyOn(ruleMatcher, 'runConflictResolution')
    try {
      const res = await del(s.id, '?expectedStatus=recording')
      expect(res.status).toBe(409)
      expect(await errorText(res)).toContain('recording is no longer active')
      expect(stopSpy).toHaveBeenCalledTimes(1)
      expect(resolveSpy).not.toHaveBeenCalled()
      expect(await scheduleStatus(s.id)).toBe('recording')
    } finally {
      resolveSpy.mockRestore()
    }
  })

  test.each(['pending', 'recording'])('%s on a completed recording id -> 404 and not deleted', async (expected) => {
    const s = await schedule('recording')
    const rec = await liveRecording(s.id)
    await prisma.recording.update({ where: { id: rec.id }, data: { status: 'completed' } })
    const res = await del(rec.id, `?expectedStatus=${expected}`)
    expect(res.status).toBe(404)
    expect(await errorText(res)).toContain('schedule not found')
    expect((await prisma.recording.findUnique({ where: { id: rec.id } }))?.status).toBe('completed')
    expect(stopSpy).not.toHaveBeenCalled()
  })

  test.each(['foo', ''])('invalid expectedStatus "%s" -> 400 and untouched', async (value) => {
    const s = await schedule()
    expect((await del(s.id, `?expectedStatus=${value}`)).status).toBe(400)
    expect(await scheduleStatus(s.id)).toBe('pending')
  })

  test('omitted: cancels a pending schedule and stops a recording one', async () => {
    const pending = await schedule()
    expect((await del(pending.id)).status).toBe(204)
    expect(await scheduleStatus(pending.id)).toBe('cancelled')

    const live = await schedule('recording')
    await liveRecording(live.id)
    expect((await del(live.id)).status).toBe(204)
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })
})

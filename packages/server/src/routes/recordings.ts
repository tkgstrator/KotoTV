import path from 'node:path'
import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import {
  buildContentDisposition,
  buildFileResponse,
  RECORDING_MEDIA_EXT_RE,
  resolveSafeRecordingPath
} from '@server/lib/recording-files'
import { recordingEncodeRoute } from '@server/routes/encode-jobs'
import { PRIVATE_NO_STORE, recordingPlaybackRoute } from '@server/routes/recording-playback'
import { recordingTracksRoute } from '@server/routes/recording-tracks'
import {
  admitManualSchedule,
  assertCanManage,
  isPrivileged,
  recordingContentType,
  serializeRecording,
  serializeSchedule
} from '@server/routes/recordings-helpers'
import {
  CreateRecordingScheduleSchema,
  PatchRecordingSchema,
  type RecordingEvent,
  RecordingListQuerySchema,
  RecordingListResponseSchema,
  RecordingSchema
} from '@server/schemas/recording.dto'
import { deleteRecordingById } from '@server/services/recording-deletion'
import { emitRecordingEvent, subscribeRecordingEvents } from '@server/services/recording-events'
import {
  cancelScheduleTimer,
  resyncScheduleTimer,
  stopActiveRecording,
  waitForRecordingRecovery
} from '@server/services/recording-manager'
import { loadPlayback, loadPlaybackMap, resolvePlaybackScope } from '@server/services/recording-playback'
import { ensureRecordingThumbnail, resolveSafeThumbnailPath } from '@server/services/recording-thumbnail'
import { runConflictResolution, withRuleMatcherLock } from '@server/services/rule-matcher'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'

const SSE_HEARTBEAT_MS = 15_000
/** Max time a thumbnail GET waits for on-demand generation before answering 503. */
const THUMBNAIL_ON_DEMAND_WAIT_MS = 5_000
const THUMBNAIL_PENDING = Symbol('thumbnail-pending')

// Event bus lives in recording-events (circular-import free); re-exported for backward compatibility.
export { emitRecordingEvent }

const ScheduleParamSchema = z.object({
  scheduleId: z.string().uuid()
})

const RecordingParamSchema = z.object({
  id: z.string().uuid()
})

const routeLogger = logger.child({ module: 'recordings-route' })

/** Re-run conflict resolution in the background after a tuner slot is freed. */
function freeTunerSlot(scheduleId: string): void {
  void runConflictResolution().catch((err) => {
    routeLogger.warn({ scheduleId, err }, 'post-cancel conflict resolution failed')
  })
}

const recordingsRoute = new Hono<{ Variables: AuthVariables }>()
  // IMPORTANT: sub-routes (GET /history, PATCH|DELETE /:id/playback, GET /:id/tracks, POST /:id/encode)
  // MUST be mounted before /:id so "history" is never captured as a recording id.
  .route('/', recordingPlaybackRoute)
  .route('/', recordingTracksRoute)
  .route('/', recordingEncodeRoute)
  // IMPORTANT: /events MUST be declared before /:id so Hono does not match "events" as a UUID!
  .get('/events', (c) => {
    return streamSSE(c, async (stream) => {
      const signal = c.req.raw.signal
      const queue: RecordingEvent[] = []
      let wake: (() => void) | null = null

      const subscriber = (event: RecordingEvent) => {
        queue.push(event)
        if (wake) {
          const fn = wake
          wake = null
          fn()
        }
      }
      const unsubscribe = subscribeRecordingEvents(subscriber)

      try {
        // Initial heartbeat confirms connection is live
        await stream.writeSSE({ event: 'ping', data: '' })

        while (!stream.aborted && !signal.aborted) {
          while (queue.length > 0 && !stream.aborted && !signal.aborted) {
            const ev = queue.shift()
            if (ev) {
              await stream.writeSSE({ data: JSON.stringify(ev) })
            }
          }

          if (stream.aborted || signal.aborted) break

          const timedOut = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
              wake = null
              signal.removeEventListener('abort', onAbort)
              resolve(true)
            }, SSE_HEARTBEAT_MS)
            const onAbort = () => {
              clearTimeout(timer)
              wake = null
              resolve(false)
            }
            wake = () => {
              clearTimeout(timer)
              signal.removeEventListener('abort', onAbort)
              resolve(false)
            }
            signal.addEventListener('abort', onAbort, { once: true })
          })

          if (timedOut && !stream.aborted && !signal.aborted) {
            await stream.writeSSE({ event: 'ping', data: '' })
          }
        }
      } catch {
        // Client disconnected
      } finally {
        unsubscribe()
      }
    })
  })
  .get('/:id/thumbnail', zValidator('param', RecordingParamSchema), async (c) => {
    const { id } = c.req.valid('param')
    const row = await prisma.recording.findUnique({
      where: { id },
      select: { id: true, filePath: true, durationSec: true, status: true, thumbnailUrl: true }
    })
    if (!row?.filePath) {
      throw new HTTPException(404, { message: 'thumbnail not found' })
    }

    let safeThumb = await resolveSafeThumbnailPath(row.filePath)
    if (!safeThumb) {
      if (row.status !== 'completed') {
        throw new HTTPException(404, { message: 'thumbnail not found' })
      }
      // Not aborted on timeout: the job keeps running and announces itself via `thumbnail-ready` SSE.
      const job = ensureRecordingThumbnail(row, { priority: 'interactive' })
      let timer: ReturnType<typeof setTimeout> | undefined
      const result = await Promise.race([
        job,
        new Promise<typeof THUMBNAIL_PENDING>((resolve) => {
          timer = setTimeout(() => resolve(THUMBNAIL_PENDING), THUMBNAIL_ON_DEMAND_WAIT_MS)
        })
      ])
      clearTimeout(timer)
      if (result === THUMBNAIL_PENDING) {
        c.header('Retry-After', '5')
        return c.json({ error: { code: 503, message: 'thumbnail is being generated' } }, 503)
      }
      if (!result) {
        throw new HTTPException(404, { message: 'thumbnail not found' })
      }
      safeThumb = result
    }

    const file = Bun.file(safeThumb)
    return new Response(file, {
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(file.size),
        'Cache-Control': 'private, max-age=86400'
      }
    })
  })
  // Authenticated direct download (RFC 9110 Range / If-Range). Declared before /:id.
  .get('/:id/file', zValidator('param', RecordingParamSchema), async (c) => {
    const { id } = c.req.valid('param')
    const row = await prisma.recording.findUnique({
      where: { id },
      select: { title: true, filePath: true, status: true }
    })
    if (!row) throw new HTTPException(404, { message: 'recording not found' })
    if (row.status === 'recording') throw new HTTPException(409, { message: 'recording is still in progress' })
    if (row.status !== 'completed' || !row.filePath)
      throw new HTTPException(404, { message: 'recording file not found' })
    const safePath = await resolveSafeRecordingPath(row.filePath, {
      allowedExts: RECORDING_MEDIA_EXT_RE,
      requireNonEmpty: true
    })
    if (!safePath) throw new HTTPException(404, { message: 'recording file not found' })
    const ext = path.extname(safePath).slice(1)
    const ifRange = c.req.header('if-range')
    return buildFileResponse(safePath, recordingContentType(ext), c.req.header('range'), {
      cacheControl: 'private, max-age=3600',
      contentDisposition: buildContentDisposition(row.title, ext),
      headOnly: c.req.method === 'HEAD',
      ...(ifRange !== undefined ? { ifRangeHeader: ifRange } : {})
    })
  })
  .get('/:id', zValidator('param', RecordingParamSchema), async (c) => {
    const { id } = c.req.valid('param')

    const includePlayback = c.req.query('includePlayback') !== 'false'
    const scope = includePlayback ? resolvePlaybackScope(c.get('auth')) : null

    const row = await prisma.recording.findUnique({ where: { id } })
    if (!row) {
      throw new HTTPException(404, { message: 'recording not found' })
    }

    if (!scope) return c.json(RecordingSchema.parse(serializeRecording(row)))
    const playback = await loadPlayback(scope, id)
    c.header('Cache-Control', PRIVATE_NO_STORE)
    return c.json(RecordingSchema.parse(serializeRecording(row, playback)))
  })
  // PATCH /api/recordings/:id — toggle the `protected` flag (owner or admin).
  .patch('/:id', zValidator('param', RecordingParamSchema), zValidator('json', PatchRecordingSchema), async (c) => {
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')
    const existing = await prisma.recording.findUnique({
      where: { id },
      select: { schedule: { select: { createdByUserId: true } } }
    })
    if (!existing) throw new HTTPException(404, { message: 'recording not found' })
    assertCanManage(c.get('auth'), existing.schedule.createdByUserId, 'recording')

    const updated = await prisma.recording.updateManyAndReturn({ where: { id }, data: { protected: body.protected } })
    const row = updated[0]
    if (!row) throw new HTTPException(404, { message: 'recording not found' })
    emitRecordingEvent({ type: 'recording-updated', recordingId: id })
    return c.json(RecordingSchema.parse(serializeRecording(row)))
  })
  .get('/', async (c) => {
    const parsedQuery = RecordingListQuerySchema.safeParse(c.req.query())
    if (!parsedQuery.success) {
      throw new HTTPException(400, { message: 'invalid pagination query parameters' })
    }
    const limit = parsedQuery.data.limit ?? 200
    const offset = parsedQuery.data.offset ?? 0
    const [schedules, recordings] = await Promise.all([
      prisma.recordingSchedule.findMany({
        orderBy: { startAt: 'asc' },
        take: limit,
        skip: offset
      }),
      prisma.recording.findMany({
        orderBy: { startedAt: 'desc' },
        take: limit,
        skip: offset
      })
    ])

    const scope = parsedQuery.data.includePlayback !== 'false' ? resolvePlaybackScope(c.get('auth')) : null
    const playbackMap = scope
      ? await loadPlaybackMap(
          scope,
          recordings.map((r) => r.id)
        )
      : null
    if (playbackMap) c.header('Cache-Control', PRIVATE_NO_STORE)

    const body = RecordingListResponseSchema.parse({
      schedules: schedules.map(serializeSchedule),
      recordings: recordings.map((r) =>
        playbackMap ? serializeRecording(r, playbackMap.get(r.id) ?? null) : serializeRecording(r)
      )
    })

    return c.json(body)
  })
  .post('/', zValidator('json', CreateRecordingScheduleSchema), async (c) => {
    const data = c.req.valid('json')
    const auth = c.get('auth')

    const startAt = new Date(data.startAt)
    const endAt = new Date(data.endAt)
    if (endAt.getTime() - Date.now() < 60_000) {
      throw new HTTPException(400, { message: 'program has already ended or has less than 1 minute remaining' })
    }

    await waitForRecordingRecovery()
    const { row, demotedIds } = await withRuleMatcherLock(() =>
      admitManualSchedule({
        channelId: data.channelId,
        programId: data.programId,
        title: data.title,
        startAt,
        endAt,
        encodeProfileId: data.encodeProfileId,
        createdByUserId: auth?.user.id ?? null
      })
    )

    for (const id of demotedIds) {
      cancelScheduleTimer(id)
      emitRecordingEvent({ type: 'schedule-updated', scheduleId: id, status: 'failed' })
    }
    resyncScheduleTimer(row)
    emitRecordingEvent({ type: 'schedule-updated', scheduleId: row.id, status: 'pending' })

    return c.json(serializeSchedule(row), 201)
  })
  // DELETE /api/recordings/:scheduleId — cancels a schedule, or deletes a recording when the id is a
  // Recording id. `?force=true` lets admins delete protected recordings. `?expectedStatus=pending|recording`
  // makes a schedule DELETE fail with 409 instead of acting on a different status. The param name and the
  // absence of a query validator are part of the Hono RPC contract (packages/client use-recordings).
  .delete('/:scheduleId', zValidator('param', ScheduleParamSchema), async (c) => {
    const { scheduleId } = c.req.valid('param')
    const auth = c.get('auth')
    const force = c.req.query('force') === 'true'
    const expectedStatus = c.req.query('expectedStatus')
    if (expectedStatus !== undefined && expectedStatus !== 'pending' && expectedStatus !== 'recording') {
      throw new HTTPException(400, { message: 'invalid expectedStatus query parameter' })
    }
    await waitForRecordingRecovery()
    const statusMismatch = (status: string | undefined) =>
      new HTTPException(409, { message: `schedule status is '${status ?? 'unknown'}', expected '${expectedStatus}'` })

    const existing = await prisma.recordingSchedule.findUnique({
      where: { id: scheduleId },
      select: { status: true, createdByUserId: true }
    })
    if (existing) {
      assertCanManage(auth, existing.createdByUserId, 'schedule')
      if (expectedStatus && existing.status !== expectedStatus) throw statusMismatch(existing.status)
      if (existing.status === 'pending') {
        // Soft-cancel (never hard-delete): a deleted rule schedule would be re-created by the matcher.
        const updated = await prisma.recordingSchedule.updateMany({
          where: { id: scheduleId, status: 'pending' },
          data: { status: 'cancelled', failureReason: null }
        })
        if (updated.count > 0) {
          cancelScheduleTimer(scheduleId)
          emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: 'cancelled' })
          freeTunerSlot(scheduleId)
          return c.body(null, 204)
        }
      }
      const current =
        existing.status === 'pending'
          ? await prisma.recordingSchedule.findUnique({ where: { id: scheduleId }, select: { status: true } })
          : existing
      // Lost the cancel race: a caller that asked to cancel a reservation must never stop a live recording.
      if (expectedStatus === 'pending') throw statusMismatch(current?.status)
      if (current?.status === 'recording') {
        const stopped = await stopActiveRecording(scheduleId, 'user_stopped')
        if (expectedStatus === 'recording' && !stopped) {
          throw new HTTPException(409, { message: 'recording is no longer active' })
        }
        freeTunerSlot(scheduleId)
        return c.body(null, 204)
      }
      throw new HTTPException(409, { message: `cannot delete schedule in status '${current?.status ?? 'unknown'}'` })
    }

    // A conditional DELETE targets schedules only; never fall through to deleting a recording.
    if (expectedStatus) throw new HTTPException(404, { message: 'schedule not found' })

    const rec = await prisma.recording.findUnique({
      where: { id: scheduleId },
      select: { protected: true, status: true, schedule: { select: { createdByUserId: true } } }
    })
    if (!rec) throw new HTTPException(404, { message: 'schedule not found' })
    assertCanManage(auth, rec.schedule.createdByUserId, 'recording')
    if (rec.status === 'recording') throw new HTTPException(409, { message: 'recording is still in progress' })
    const allowProtected = force && isPrivileged(auth)
    if (rec.protected && !allowProtected) throw new HTTPException(409, { message: 'recording is protected' })

    const result = await deleteRecordingById(scheduleId, { force: allowProtected })
    if (result === 'deleted') return c.body(null, 204)
    if (result === 'not_found') throw new HTTPException(404, { message: 'recording not found' })
    throw new HTTPException(409, {
      message: result === 'protected' ? 'recording is protected' : 'recording is still in progress'
    })
  })

export default recordingsRoute

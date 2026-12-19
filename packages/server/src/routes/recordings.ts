import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import {
  CreateRecordingScheduleSchema,
  type Recording,
  type RecordingEvent,
  RecordingListQuerySchema,
  RecordingListResponseSchema,
  type RecordingSchedule,
  RecordingScheduleSchema,
  RecordingSchema
} from '@server/schemas/recording.dto'
import { cancelScheduleTimer, resyncScheduleTimer, stopActiveRecording } from '@server/services/recording-manager'
import { ensureRecordingThumbnail, resolveSafeThumbnailPath } from '@server/services/recording-thumbnail'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'

const SSE_HEARTBEAT_MS = 15_000
/** Max time a thumbnail GET waits for on-demand generation before answering 503. */
const THUMBNAIL_ON_DEMAND_WAIT_MS = 5_000
const THUMBNAIL_PENDING = Symbol('thumbnail-pending')

// Module-level subscriber set; streaming/recording layers call emitRecordingEvent.
const subscribers = new Set<(event: RecordingEvent) => void>()

export function emitRecordingEvent(event: RecordingEvent): void {
  for (const fn of [...subscribers]) {
    try {
      fn(event)
    } catch {
      subscribers.delete(fn)
    }
  }
}

const ScheduleParamSchema = z.object({
  scheduleId: z.string().uuid()
})

const RecordingParamSchema = z.object({
  id: z.string().uuid()
})

function serializeSchedule(row: {
  id: string
  channelId: string
  programId: string
  title: string
  startAt: Date
  endAt: Date
  status: string
  ruleId: string | null
  encodeProfileId: string | null
  failureReason: string | null
  createdAt: Date
  updatedAt: Date
}): RecordingSchedule {
  return RecordingScheduleSchema.parse({
    id: row.id,
    channelId: row.channelId,
    programId: row.programId,
    title: row.title,
    startAt: row.startAt.toISOString(),
    endAt: row.endAt.toISOString(),
    status: row.status,
    ruleId: row.ruleId,
    encodeProfileId: row.encodeProfileId,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  })
}

function serializeRecording(row: {
  id: string
  scheduleId: string
  channelId: string
  title: string
  startedAt: Date
  endedAt: Date | null
  filePath: string | null
  sizeBytes: bigint | null
  durationSec: number | null
  thumbnailUrl: string | null
  status: string
  createdAt: Date
  updatedAt: Date
}): Recording {
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    channelId: row.channelId,
    title: row.title,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    filePath: row.filePath,
    sizeBytes: row.sizeBytes !== null ? Number(row.sizeBytes) : null,
    durationSec: row.durationSec,
    thumbnailUrl: row.thumbnailUrl,
    status: row.status as Recording['status'],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

const recordingsRoute = new Hono<{ Variables: AuthVariables }>()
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
      subscribers.add(subscriber)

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
        subscribers.delete(subscriber)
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
  .get('/:id', zValidator('param', RecordingParamSchema), async (c) => {
    const { id } = c.req.valid('param')

    const row = await prisma.recording.findUnique({ where: { id } })
    if (!row) {
      throw new HTTPException(404, { message: 'recording not found' })
    }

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

    const body = RecordingListResponseSchema.parse({
      schedules: schedules.map(serializeSchedule),
      recordings: recordings.map(serializeRecording)
    })

    return c.json(body)
  })
  .post('/', zValidator('json', CreateRecordingScheduleSchema), async (c) => {
    const data = c.req.valid('json')
    const auth = c.get('auth')

    const startAt = new Date(data.startAt)
    const endAt = new Date(data.endAt)
    const nowMs = Date.now()
    if (endAt.getTime() - nowMs < 60_000) {
      throw new HTTPException(400, { message: 'program has already ended or has less than 1 minute remaining' })
    }

    let row: {
      id: string
      channelId: string
      programId: string
      title: string
      startAt: Date
      endAt: Date
      status: string
      ruleId: string | null
      encodeProfileId: string | null
      failureReason: string | null
      createdAt: Date
      updatedAt: Date
    }
    try {
      row = await prisma.recordingSchedule.create({
        data: {
          channelId: data.channelId,
          programId: data.programId,
          title: data.title,
          startAt,
          endAt,
          isManual: true,
          createdByUserId: auth?.user.id ?? null,
          ...(data.encodeProfileId !== undefined ? { encodeProfileId: data.encodeProfileId } : {})
        }
      })
    } catch (err) {
      const e = err as { code?: string }
      if (e.code === 'P2002') {
        throw new HTTPException(409, { message: 'schedule already exists' })
      }
      if (e.code === 'P2003') {
        throw new HTTPException(400, { message: 'referenced encodeProfileId does not exist' })
      }
      throw err
    }

    resyncScheduleTimer({
      id: row.id,
      channelId: row.channelId,
      title: row.title,
      startAt: row.startAt,
      endAt: row.endAt,
      encodeProfileId: row.encodeProfileId
    })
    emitRecordingEvent({ type: 'schedule-updated', scheduleId: row.id, status: 'pending' })

    return c.json(serializeSchedule(row), 201)
  })
  .delete('/:scheduleId', zValidator('param', ScheduleParamSchema), async (c) => {
    const { scheduleId } = c.req.valid('param')
    const auth = c.get('auth')

    const existing = await prisma.recordingSchedule.findUnique({ where: { id: scheduleId } })
    if (!existing) {
      throw new HTTPException(404, { message: 'schedule not found' })
    }

    // RBAC: admins may cancel any schedule; members may cancel only their own schedules.
    if (env.AUTH_MODE !== 'disabled' && auth && auth.user.role !== 'admin') {
      if (existing.createdByUserId !== auth.user.id) {
        throw new HTTPException(403, { message: 'cannot cancel another user or rule schedule' })
      }
    }

    if (existing.status === 'recording') {
      const stopped = await stopActiveRecording(scheduleId)
      if (!stopped) {
        await prisma.recordingSchedule.update({
          where: { id: scheduleId },
          data: { status: 'cancelled' }
        })
        emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: 'cancelled' })
      }
      return new Response(null, { status: 204 })
    }

    if (existing.status !== 'pending') {
      throw new HTTPException(409, { message: `cannot delete schedule in status '${existing.status}'` })
    }

    await prisma.recordingSchedule.delete({ where: { id: scheduleId } })
    cancelScheduleTimer(scheduleId)
    emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: 'cancelled' })

    return new Response(null, { status: 204 })
  })

export default recordingsRoute

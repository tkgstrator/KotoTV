// Post-recording encode job routes (Feature 7).
//  * `encodeJobsRoute`      -> mounted at /api/encode-jobs (GET list, DELETE cancel)
//  * `recordingEncodeRoute` -> mounted on recordingsRoute BEFORE `/:id` (POST /:id/encode)
// Internal paths (tempOutputPath, pendingOriginalDeletePaths, outputPath) are never serialized.

import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPath } from '@server/lib/recording-files'
import { assertCanManage, isPrivileged } from '@server/routes/recordings-helpers'
import {
  CreateEncodeJobSchema,
  type EncodeJob,
  EncodeJobListQuerySchema,
  type EncodeJobListResponse,
  EncodeJobSchema
} from '@server/schemas/encode-profile.dto'
import { notifyEncodeJobEnqueued } from '@server/services/encode-hooks'
import { cancelRunningEncodeJob, isRecordingEncodeTombstoned } from '@server/services/encode-queue'
import { emitRecordingEvent } from '@server/services/recording-events'
import { withRecordingMediaLock } from '@server/services/recording-media-lock'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'

const IdParamSchema = z.object({ id: z.string().uuid() })
const MAX_CANCEL_ATTEMPTS = 3

const JOB_INCLUDE = {
  recording: { select: { title: true } },
  profile: { select: { name: true } }
} as const

type JobRow = {
  id: string
  recordingId: string
  profileId: string | null
  timing: 'immediate' | 'idle'
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  progress: number
  deleteOriginal: boolean
  originalSizeBytes: bigint | null
  encodedSizeBytes: bigint | null
  errorReason: string | null
  startedAt: Date | null
  completedAt: Date | null
  createdAt: Date
  updatedAt: Date
  recording: { title: string } | null
  profile: { name: string } | null
}

export function serializeEncodeJob(row: JobRow): EncodeJob {
  return EncodeJobSchema.parse({
    id: row.id,
    recordingId: row.recordingId,
    recordingTitle: row.recording?.title ?? null,
    profileId: row.profileId,
    profileName: row.profile?.name ?? null,
    timing: row.timing,
    status: row.status,
    progress: Math.max(0, Math.min(100, row.progress)),
    deleteOriginal: row.deleteOriginal,
    originalSizeBytes: row.originalSizeBytes === null ? null : Number(row.originalSizeBytes),
    encodedSizeBytes: row.encodedSizeBytes === null ? null : Number(row.encodedSizeBytes),
    errorReason: row.errorReason,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  })
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'P2002'
}

/** Optional JSON body: an empty body (or no Content-Type) selects every default. */
async function readOptionalJson(req: Request): Promise<unknown> {
  const text = await req.text()
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new HTTPException(400, { message: 'malformed JSON body' })
  }
}

export const encodeJobsRoute = new Hono<{ Variables: AuthVariables }>()
  .get('/', zValidator('query', EncodeJobListQuerySchema), async (c) => {
    const { status, recordingId, limit, offset } = c.req.valid('query')
    const auth = c.get('auth')
    const where = {
      ...(status ? { status } : {}),
      ...(recordingId ? { recordingId } : {}),
      ...(isPrivileged(auth) ? {} : { recording: { schedule: { createdByUserId: auth?.user.id ?? '' } } })
    }
    const [rows, total] = await Promise.all([
      prisma.encodeJob.findMany({
        where,
        include: JOB_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset
      }),
      prisma.encodeJob.count({ where })
    ])
    const body: EncodeJobListResponse = { jobs: rows.map(serializeEncodeJob), total }
    return c.json(body)
  })
  .delete('/:id', zValidator('param', IdParamSchema), async (c) => {
    const { id } = c.req.valid('param')
    const job = await prisma.encodeJob.findUnique({
      where: { id },
      select: {
        status: true,
        recordingId: true,
        recording: { select: { schedule: { select: { createdByUserId: true } } } }
      }
    })
    if (!job) throw new HTTPException(404, { message: 'encode job not found' })
    assertCanManage(c.get('auth'), job.recording.schedule.createdByUserId, 'encode job')

    const emitCancelled = () =>
      emitRecordingEvent({
        type: 'encode-job-updated',
        jobId: id,
        recordingId: job.recordingId,
        status: 'cancelled',
        progress: 0
      })
    // Bounded retry: a running job that was preempted back to `pending` (or re-claimed) between our
    // steps is cancelled on the next pass. Success is only ever reported from the authoritative row.
    for (let attempt = 0; attempt < MAX_CANCEL_ATTEMPTS; attempt++) {
      const cancelPending = await prisma.encodeJob.updateMany({
        where: { id, status: 'pending' },
        data: { status: 'cancelled', errorReason: 'user_cancelled', completedAt: new Date() }
      })
      if (cancelPending.count > 0) {
        emitCancelled()
        return c.body(null, 204)
      }
      // Running here: abort and await the runner, then re-read (it may have completed / failed /
      // been requeued instead of settling to `cancelled`).
      if (await cancelRunningEncodeJob(id)) continue
      // Running row without a local runner (stale / interrupted): CAS it to cancelled.
      const cancelStale = await prisma.encodeJob.updateMany({
        where: { id, status: 'running' },
        data: { status: 'cancelled', errorReason: 'user_cancelled', tempOutputPath: null, completedAt: new Date() }
      })
      if (cancelStale.count > 0) {
        emitCancelled()
        return c.body(null, 204)
      }
      break
    }
    const current = await prisma.encodeJob.findUnique({ where: { id }, select: { status: true } })
    if (!current) throw new HTTPException(404, { message: 'encode job not found' })
    if (current.status === 'cancelled') return c.body(null, 204)
    throw new HTTPException(409, { message: `encode job already ${current.status}` })
  })

export const recordingEncodeRoute = new Hono<{ Variables: AuthVariables }>().post(
  '/:id/encode',
  zValidator('param', IdParamSchema),
  async (c) => {
    const { id } = c.req.valid('param')
    const parsed = CreateEncodeJobSchema.safeParse(await readOptionalJson(c.req.raw))
    if (!parsed.success) throw new HTTPException(400, { message: 'invalid encode job request' })
    const body = parsed.data

    const rec = await prisma.recording.findUnique({
      where: { id },
      select: { status: true, filePath: true, schedule: { select: { createdByUserId: true } } }
    })
    if (!rec) throw new HTTPException(404, { message: 'recording not found' })
    assertCanManage(c.get('auth'), rec.schedule.createdByUserId, 'recording')
    if (rec.status !== 'completed') throw new HTTPException(409, { message: 'recording is not completed' })
    const safePath = rec.filePath
      ? await resolveSafeRecordingPath(rec.filePath, { allowedExts: RECORDING_MEDIA_EXT_RE, requireNonEmpty: true })
      : null
    if (!safePath) throw new HTTPException(422, { message: 'recording file missing' })

    const profile = body.profileId
      ? await prisma.encodeProfile.findUnique({ where: { id: body.profileId } })
      : await prisma.encodeProfile.findFirst({ orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] })
    if (!profile) {
      throw new HTTPException(body.profileId ? 404 : 422, {
        message: body.profileId ? 'encode profile not found' : 'no encode profile configured'
      })
    }

    const created = await withRecordingMediaLock(id, async () => {
      // Re-check under the lock: a deletion may have tombstoned or removed the recording.
      if (isRecordingEncodeTombstoned(id)) throw new HTTPException(409, { message: 'recording is being deleted' })
      const fresh = await prisma.recording.findUnique({ where: { id }, select: { status: true, filePath: true } })
      if (!fresh) throw new HTTPException(404, { message: 'recording not found' })
      if (fresh.status !== 'completed' || fresh.filePath !== rec.filePath) {
        throw new HTTPException(409, { message: 'recording changed; retry' })
      }
      const active = await prisma.encodeJob.count({
        where: { recordingId: id, status: { in: ['pending', 'running'] } }
      })
      if (active > 0) throw new HTTPException(409, { message: 'an encode job is already active' })
      try {
        return await prisma.encodeJob.create({
          data: {
            recordingId: id,
            profileId: profile.id,
            timing: body.timing ?? profile.timing,
            deleteOriginal: body.deleteOriginal ?? (profile.deleteOriginal || env.ENCODE_DELETE_ORIGINAL)
          },
          include: JOB_INCLUDE
        })
      } catch (err) {
        if (isUniqueViolation(err)) throw new HTTPException(409, { message: 'an encode job is already active' })
        throw err
      }
    })

    emitRecordingEvent({
      type: 'encode-job-updated',
      jobId: created.id,
      recordingId: id,
      status: 'pending',
      progress: 0
    })
    notifyEncodeJobEnqueued()
    return c.json(serializeEncodeJob(created), 201)
  }
)

export default encodeJobsRoute

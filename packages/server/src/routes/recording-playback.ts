// Playback resume & watch history routes (Phase 2, Feature 1). Mounted on recordingsRoute BEFORE
// `/:id` (Step 2 wiring): `recordingsRoute.route('/', recordingPlaybackRoute)`.
//
//   GET    /api/recordings/history          caller-scoped watch history (paginated)
//   PATCH  /api/recordings/:id/playback     save resume position (status-aware, monotonic)
//   DELETE /api/recordings/:id/playback     forget resume position
//
// Every response (incl. errors) is per-user data: `Cache-Control: private, no-store`.

import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { serializePlayback, serializeRecording } from '@server/routes/recordings-helpers'
import {
  PatchRecordingPlaybackSchema,
  RecordingHistoryQuerySchema,
  RecordingHistoryResponseSchema
} from '@server/schemas/recording.dto'
import {
  deleteRecordingPlayback,
  listPlaybackHistory,
  PlaybackError,
  type PlaybackScope,
  resolvePlaybackScope,
  upsertRecordingPlayback
} from '@server/services/recording-playback'
import { type Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'

export const PRIVATE_NO_STORE = 'private, no-store'

const RecordingParamSchema = z.object({ id: z.string().uuid() })

type Ctx = Context<{ Variables: AuthVariables }>

/** Mark the response private and resolve the caller's scope (401 when there is none). */
function scopeFor(c: Ctx): PlaybackScope {
  c.header('Cache-Control', PRIVATE_NO_STORE)
  const scope = resolvePlaybackScope(c.get('auth'))
  if (!scope) throw new HTTPException(401, { message: 'authentication required' })
  return scope
}

function rethrow(err: unknown): never {
  if (err instanceof PlaybackError) throw new HTTPException(err.status, { message: err.message })
  throw err
}

const invalid = (what: string) => new HTTPException(400, { message: `invalid ${what}` })

export const recordingPlaybackRoute = new Hono<{ Variables: AuthVariables }>()
  // IMPORTANT: declared before any `/:id` route so "history" is never matched as a recording id.
  .get('/history', async (c) => {
    const scope = scopeFor(c)
    const parsed = RecordingHistoryQuerySchema.safeParse(c.req.query())
    if (!parsed.success) throw invalid('history query parameters')
    const page = await listPlaybackHistory(scope, parsed.data)
    const body = RecordingHistoryResponseSchema.parse({
      items: page.items.map((item) => ({
        recording: serializeRecording(item.recording),
        playback: serializePlayback(item.playback)
      })),
      total: page.total
    })
    return c.json(body)
  })
  .patch(
    '/:id/playback',
    zValidator('param', RecordingParamSchema, (result, c) => {
      c.header('Cache-Control', PRIVATE_NO_STORE)
      if (!result.success) throw invalid('recording id')
    }),
    zValidator('json', PatchRecordingPlaybackSchema, (result, c) => {
      c.header('Cache-Control', PRIVATE_NO_STORE)
      if (!result.success) throw invalid('playback body')
    }),
    async (c) => {
      const scope = scopeFor(c)
      const { id } = c.req.valid('param')
      const row = await upsertRecordingPlayback(scope, id, c.req.valid('json')).catch(rethrow)
      return c.json(serializePlayback(row))
    }
  )
  .delete(
    '/:id/playback',
    zValidator('param', RecordingParamSchema, (result, c) => {
      c.header('Cache-Control', PRIVATE_NO_STORE)
      if (!result.success) throw invalid('recording id')
    }),
    async (c) => {
      const scope = scopeFor(c)
      await deleteRecordingPlayback(scope, c.req.valid('param').id)
      return c.body(null, 204)
    }
  )

export default recordingPlaybackRoute

// GET /api/recordings/:id/tracks — audio tracks of a completed or in-progress recording.
// Mounted on recordingsRoute BEFORE `/:id` (Step 2 wiring).

import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { prisma } from '@server/lib/prisma'
import { resolveSafeRecordingPath } from '@server/lib/recording-files'
import { type RecordingTracksResponse, RecordingTracksResponseSchema } from '@server/schemas/recording.dto'
import { probeRecordingAudioTracks } from '@server/services/media-probe'
import { Hono } from 'hono'
import { z } from 'zod'

const TrackParamSchema = z.object({ id: z.string().uuid() })

/** In-progress recordings are probed from their non-empty `.tmp.ts`. */
export const IN_PROGRESS_TMP_RE = /\.tmp\.ts$/i

/** Resolve the probe-able media path of a recording row; null when unavailable. */
export async function resolveRecordingMediaPath(row: {
  status: string
  filePath: string | null
  tempFilePath: string | null
}): Promise<{ path: string; inProgress: boolean } | null> {
  if (row.status === 'completed' && row.filePath) {
    const safe = await resolveSafeRecordingPath(row.filePath)
    return safe ? { path: safe, inProgress: false } : null
  }
  if (row.status === 'recording' && row.tempFilePath) {
    const safe = await resolveSafeRecordingPath(row.tempFilePath, {
      allowedExts: IN_PROGRESS_TMP_RE,
      requireNonEmpty: true
    })
    return safe ? { path: safe, inProgress: true } : null
  }
  return null
}

export const recordingTracksRoute = new Hono<{ Variables: AuthVariables }>().get(
  '/:id/tracks',
  zValidator('param', TrackParamSchema),
  async (c) => {
    const { id } = c.req.valid('param')
    const row = await prisma.recording.findUnique({
      where: { id },
      select: { status: true, filePath: true, tempFilePath: true, schedule: { select: { programId: true } } }
    })
    if (!row) return c.json({ error: { code: 'RECORDING_NOT_FOUND', message: 'recording not found' } }, 404)
    if (row.status === 'failed') {
      return c.json({ error: { code: 'RECORDING_FILE_MISSING', message: 'recording failed' } }, 422)
    }

    const media = await resolveRecordingMediaPath(row)
    if (!media) {
      return c.json({ error: { code: 'RECORDING_FILE_MISSING', message: 'recording file is not available' } }, 422)
    }

    const tracks = await probeRecordingAudioTracks(id, media.path, media.inProgress, {
      programId: row.schedule?.programId ?? null
    })
    if (tracks === null) {
      return c.json({ error: { code: 'PROBE_FAILED', message: 'failed to probe audio tracks' } }, 503, {
        'Retry-After': '5'
      })
    }

    const body = { recordingId: id, tracks } satisfies RecordingTracksResponse
    RecordingTracksResponseSchema.parse(body)
    c.header('Cache-Control', media.inProgress ? 'private, no-store' : 'private, max-age=60')
    return c.json(body, 200)
  }
)

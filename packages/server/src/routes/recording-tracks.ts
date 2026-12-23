// GET /api/recordings/:id/tracks — audio tracks of a completed or in-progress recording.
// GET /api/recordings/:id/subtitles — text subtitle tracks (MKV only; empty for .ts / .mp4).
// GET /api/recordings/:id/subtitles/:index — plain-text timed cues of one subtitle track.
// Mounted on recordingsRoute BEFORE `/:id` (Step 2 wiring).

import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { prisma } from '@server/lib/prisma'
import { resolveSafeRecordingPath } from '@server/lib/recording-files'
import { type RecordingTracksResponse, RecordingTracksResponseSchema } from '@server/schemas/recording.dto'
import {
  type SubtitleCuesResponse,
  SubtitleCuesResponseSchema,
  type SubtitleTracksResponse,
  SubtitleTracksResponseSchema
} from '@server/schemas/recording-subtitles.dto'
import { probeRecordingAudioTracks } from '@server/services/media-probe'
import { loadSubtitleCues, probeSubtitleTracks } from '@server/services/recording-subtitles'
import { type Context, Hono } from 'hono'
import { z } from 'zod'

const TrackParamSchema = z.object({ id: z.string().uuid() })
const SubtitleParamSchema = TrackParamSchema.extend({
  index: z
    .string()
    .regex(/^\d{1,3}$/, 'index must be a non-negative integer')
    .transform(Number)
})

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

type RecordingMedia = { path: string; inProgress: boolean; programId: string | null }

/** Look up a recording and its safe media path, or build the 404 / 422 response explaining why not. */
async function loadRecordingMedia(c: Context, id: string) {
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
  return { ...media, programId: row.schedule?.programId ?? null } satisfies RecordingMedia
}

const subtitleProbeFailed = (c: Context) =>
  c.json({ error: { code: 'PROBE_FAILED', message: 'failed to probe subtitle tracks' } }, 503, { 'Retry-After': '5' })

const cacheControl = (media: RecordingMedia) => (media.inProgress ? 'private, no-store' : 'private, max-age=60')

export const recordingTracksRoute = new Hono<{ Variables: AuthVariables }>()
  .get('/:id/tracks', zValidator('param', TrackParamSchema), async (c) => {
    const { id } = c.req.valid('param')
    const media = await loadRecordingMedia(c, id)
    if (media instanceof Response) return media

    const tracks = await probeRecordingAudioTracks(id, media.path, media.inProgress, { programId: media.programId })
    if (tracks === null) {
      return c.json({ error: { code: 'PROBE_FAILED', message: 'failed to probe audio tracks' } }, 503, {
        'Retry-After': '5'
      })
    }

    const body = { recordingId: id, tracks } satisfies RecordingTracksResponse
    RecordingTracksResponseSchema.parse(body)
    c.header('Cache-Control', cacheControl(media))
    return c.json(body, 200)
  })
  .get('/:id/subtitles', zValidator('param', TrackParamSchema), async (c) => {
    const { id } = c.req.valid('param')
    const media = await loadRecordingMedia(c, id)
    if (media instanceof Response) return media

    const tracks = await probeSubtitleTracks(id, media.path)
    if (tracks === null) return subtitleProbeFailed(c)

    const body = { tracks } satisfies SubtitleTracksResponse
    SubtitleTracksResponseSchema.parse(body)
    c.header('Cache-Control', cacheControl(media))
    return c.json(body, 200)
  })
  .get('/:id/subtitles/:index', zValidator('param', SubtitleParamSchema), async (c) => {
    const { id, index } = c.req.valid('param')
    const media = await loadRecordingMedia(c, id)
    if (media instanceof Response) return media

    const tracks = await probeSubtitleTracks(id, media.path)
    if (tracks === null) return subtitleProbeFailed(c)
    if (!tracks.some((track) => track.index === index)) {
      return c.json(
        { error: { code: 'INVALID_SUBTITLE_TRACK', message: 'subtitle index is out of range for this recording' } },
        422
      )
    }

    const cues = await loadSubtitleCues(id, media.path, index)
    if (cues === null) {
      return c.json({ error: { code: 'SUBTITLES_UNAVAILABLE', message: 'subtitles are not ready' } }, 503, {
        'Retry-After': '5'
      })
    }

    const body = { cues } satisfies SubtitleCuesResponse
    SubtitleCuesResponseSchema.parse(body)
    c.header('Cache-Control', cacheControl(media))
    return c.json(body, 200)
  })

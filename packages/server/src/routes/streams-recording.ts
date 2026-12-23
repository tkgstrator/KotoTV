// POST /api/streams/recording/:recordingId — VOD playback of completed recordings and chase
// playback of in-progress ones. The body is optional (Apple KotoTVCore posts without a body):
// an empty body / missing Content-Type means `{ audioTrackIndex: 0, dualMonoMode: 'both' }`.
//
// A recording may flip `recording -> completed` (tmp rename) between the DB read and the open, so
// admission retries a bounded number of times and falls through to VOD once the row is completed.
// Each attempt captures the recording's invalidation generation BEFORE the DB read / path resolution /
// probe and hands it to the stream manager: a source swapped meanwhile (encode replace, delete) fails
// with `recording_invalidated` and the attempt re-reads the row instead of booting the stale path.

import type { AuthVariables } from '@server/lib/auth-middleware'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPath } from '@server/lib/recording-files'
import { IN_PROGRESS_TMP_RE } from '@server/routes/recording-tracks'
import {
  type StartRecordingStreamRequest,
  StartRecordingStreamRequestSchema,
  type StartStreamResponse,
  StartStreamResponseSchema
} from '@server/schemas/stream.dto'
import {
  isAudioTrackIndexInvalid,
  probeRecordingAudioTracks,
  shouldEnableAacDualMono
} from '@server/services/media-probe'
import { type LeaseOwner, streamManager } from '@server/services/stream-manager'
import type { Context } from 'hono'

const routeLogger = logger.child({ module: 'streams-recording-route' })

const TRANSITION_ATTEMPTS = 3 // initial try + 2 bounded retries
const TRANSITION_DELAY_MS = 150

type Ctx = Context<{ Variables: AuthVariables }>
type RecordingRow = {
  status: string
  filePath: string | null
  tempFilePath: string | null
  schedule: { programId: string } | null
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const loadRow = (recordingId: string): Promise<RecordingRow | null> =>
  prisma.recording.findUnique({
    where: { id: recordingId },
    select: { status: true, filePath: true, tempFilePath: true, schedule: { select: { programId: true } } }
  })

const errorBody = (code: string, message: string) => ({ error: { code, message } })

/** Parse the optional JSON body. Returns null on malformed JSON / schema violation. */
export async function parseRecordingStreamBody(c: Ctx): Promise<StartRecordingStreamRequest | null> {
  const text = await c.req.text().catch(() => '')
  if (text.trim() === '') return StartRecordingStreamRequestSchema.parse({})
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = StartRecordingStreamRequestSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function isEnoent(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOENT'
}

/** Only a recording-scoped invalidation is retried (never an owner revocation or shutdown). */
const isInvalidated = (err: unknown) => err instanceof Error && err.message === 'recording_invalidated'

function startFailure(c: Ctx, recordingId: string, err: unknown) {
  const raw = err instanceof Error ? err.message : ''
  if (raw === 'max_vod_sessions_reached') {
    routeLogger.warn({ recordingId }, 'maximum concurrent VOD transcodes reached')
    return c.json(errorBody('STREAM_START_FAILED', 'maximum concurrent recording playbacks reached'), 503, {
      'Retry-After': '5'
    })
  }
  if (raw === 'chase_disk_low') {
    routeLogger.warn({ recordingId }, 'chase playback refused: recordings disk headroom too low')
    return c.json(errorBody('STREAM_START_FAILED', 'not enough free disk space for chase playback'), 503, {
      'Retry-After': '30'
    })
  }
  routeLogger.error({ recordingId, err }, 'failed to start recording stream')
  return c.json(errorBody('STREAM_START_FAILED', 'failed to start recording stream'), 503, { 'Retry-After': '2' })
}

function ok(c: Ctx, lease: { sessionId: string; playlistUrl: string }, isChase: boolean) {
  const body = { sessionId: lease.sessionId, playlistUrl: lease.playlistUrl, isChase } satisfies StartStreamResponse
  StartStreamResponseSchema.parse(body)
  return c.json(body, 201)
}

const invalidTrack = (c: Ctx) =>
  c.json(errorBody('INVALID_AUDIO_TRACK', 'audioTrackIndex is out of range for this recording'), 422)

export async function handleStartRecordingStream(c: Ctx, recordingId: string) {
  const req = await parseRecordingStreamBody(c)
  if (!req) return c.json(errorBody('INVALID_REQUEST', 'malformed request body'), 400)
  const auth = c.get('auth')
  const owner: LeaseOwner = { userId: auth?.user.id ?? null, authSessionId: auth?.session.id ?? null }
  const audio = { audioTrackIndex: req.audioTrackIndex, dualMonoMode: req.dualMonoMode }

  let expectedGen = streamManager.recordingGeneration(recordingId)
  let row = await loadRow(recordingId)
  if (!row) return c.json(errorBody('RECORDING_NOT_FOUND', 'recording not found'), 404)

  let invalidated: unknown = null // set when the LAST attempt lost a race with a recording invalidation
  for (let attempt = 0; attempt < TRANSITION_ATTEMPTS; attempt++) {
    invalidated = null
    if (attempt > 0) {
      await sleep(TRANSITION_DELAY_MS)
      expectedGen = streamManager.recordingGeneration(recordingId)
      row = await loadRow(recordingId)
      if (!row) return c.json(errorBody('RECORDING_NOT_FOUND', 'recording not found'), 404)
    }
    const programId = row.schedule?.programId ?? null

    if (row.status === 'completed') {
      if (!row.filePath) {
        return c.json(errorBody('RECORDING_FILE_MISSING', 'recording file is not available'), 422)
      }
      const safePath = await resolveSafeRecordingPath(row.filePath, { allowedExts: RECORDING_MEDIA_EXT_RE })
      if (!safePath) {
        routeLogger.warn({ recordingId }, 'recording file missing or outside RECORDINGS_DIR')
        return c.json(errorBody('RECORDING_FILE_NOT_FOUND', 'recording file not found on disk'), 404)
      }
      // Default selection skips the probe entirely (Phase 1 latency / behaviour preserved).
      const needsProbe = audio.audioTrackIndex > 0 || audio.dualMonoMode !== 'both'
      const tracks = needsProbe ? await probeRecordingAudioTracks(recordingId, safePath, false, { programId }) : null
      if (isAudioTrackIndexInvalid(tracks, audio.audioTrackIndex)) return invalidTrack(c)
      try {
        const lease = await streamManager.acquireRecording(recordingId, safePath, owner, {
          audio,
          enableAacDualMono: shouldEnableAacDualMono(tracks, audio.audioTrackIndex),
          expectedGen
        })
        return ok(c, lease, false)
      } catch (err) {
        if (!isInvalidated(err)) return startFailure(c, recordingId, err)
        invalidated = err
        continue
      }
    }

    if (row.status !== 'recording') break // failed

    const safeTmp = row.tempFilePath
      ? await resolveSafeRecordingPath(row.tempFilePath, { allowedExts: IN_PROGRESS_TMP_RE })
      : null
    if (!safeTmp) continue // renamed / not yet created: treat like ENOENT and re-query

    let tracks: Awaited<ReturnType<typeof probeRecordingAudioTracks>> = null
    if (audio.audioTrackIndex > 0 || audio.dualMonoMode !== 'both') {
      const nonEmpty = await resolveSafeRecordingPath(safeTmp, {
        allowedExts: IN_PROGRESS_TMP_RE,
        requireNonEmpty: true
      })
      if (nonEmpty) tracks = await probeRecordingAudioTracks(recordingId, nonEmpty, true, { programId })
      if (isAudioTrackIndexInvalid(tracks, audio.audioTrackIndex)) return invalidTrack(c)
    }
    try {
      const lease = await streamManager.acquireChase(recordingId, safeTmp, owner, {
        audio,
        enableAacDualMono: shouldEnableAacDualMono(tracks, audio.audioTrackIndex),
        expectedGen
      })
      return ok(c, lease, true)
    } catch (err) {
      if (isInvalidated(err)) invalidated = err
      else if (!isEnoent(err)) return startFailure(c, recordingId, err)
    }
  }

  if (invalidated) return startFailure(c, recordingId, invalidated) // 503 + Retry-After

  if (row?.status === 'failed') {
    return c.json(errorBody('RECORDING_FILE_MISSING', 'recording failed and has no playable file'), 422)
  }
  return c.json(errorBody('RECORDING_FILE_MISSING', 'recording file is not available yet'), 422)
}

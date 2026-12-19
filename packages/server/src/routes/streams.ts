import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import {
  StartStreamRequestSchema,
  type StartStreamResponse,
  StartStreamResponseSchema
} from '@server/schemas/stream.dto'
import { streamManager } from '@server/services/stream-manager'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'

const SegmentParamSchema = z.object({
  sessionId: z.string().uuid(),
  segment: z.string().regex(/^(init\.mp4|\d{4,6}\.(ts|m4s)|seg\.\d+\.m4s|part\.\d+\.\d+\.m4s)$/)
})

const SessionParamSchema = z.object({
  sessionId: z.string().uuid()
})

const StartStreamParamSchema = z.object({
  channelId: z.string().regex(/^\d{1,15}$/, 'channelId must be numeric')
})

const StartRecordingStreamParamSchema = z.object({
  recordingId: z.string().uuid()
})

const routeLogger = logger.child({ module: 'streams-route' })

async function resolveSafeRecordingPath(filePath: string): Promise<string | null> {
  try {
    const [realBase, realTarget] = await Promise.all([realpath(env.RECORDINGS_DIR), realpath(filePath)])
    const prefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`
    if (!realTarget.startsWith(prefix)) {
      return null
    }
    return realTarget
  } catch {
    return null
  }
}

function segmentContentType(segment: string): string {
  if (segment === 'init.mp4') return 'video/mp4'
  if (segment.endsWith('.m4s')) return 'video/iso.segment'
  return 'video/mp2t'
}

function buildFileResponse(file: ReturnType<typeof Bun.file>, contentType: string, rangeHeader?: string): Response {
  const size = file.size
  const baseHeaders: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=6',
    'Referrer-Policy': 'no-referrer'
  }

  if (rangeHeader && size > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
    if (match) {
      const startStr = match[1] ?? ''
      const endStr = match[2] ?? ''
      let start: number
      let end: number
      if (startStr === '' && endStr !== '') {
        const suffix = Number.parseInt(endStr, 10)
        start = Math.max(0, size - suffix)
        end = size - 1
      } else {
        start = Number.parseInt(startStr, 10)
        end = endStr !== '' ? Math.min(size - 1, Number.parseInt(endStr, 10)) : size - 1
      }
      if (!Number.isNaN(start) && !Number.isNaN(end) && start >= 0 && start <= end && end < size) {
        const chunk = file.slice(start, end + 1)
        return new Response(chunk, {
          status: 206,
          headers: {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${size}`,
            'Content-Length': String(end - start + 1)
          }
        })
      }
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${size}` }
      })
    }
  }

  return new Response(file, {
    headers: {
      ...baseHeaders,
      'Content-Length': String(size)
    }
  })
}

const streamsRoute = new Hono<{ Variables: AuthVariables }>()
  .post(
    '/live/:channelId',
    zValidator('param', StartStreamParamSchema),
    zValidator('json', StartStreamRequestSchema),
    async (c) => {
      const { channelId } = c.req.valid('param')
      const { codec, quality, mode } = c.req.valid('json')
      const auth = c.get('auth')

      try {
        const { sessionId, playlistUrl, mode: resolvedMode } = await streamManager.acquireLive(
          channelId,
          codec,
          quality,
          {
            userId: auth?.user.id ?? null,
            authSessionId: auth?.session.id ?? null
          },
          mode
        )

        const body = {
          sessionId,
          playlistUrl,
          mode: resolvedMode
        } satisfies StartStreamResponse

        StartStreamResponseSchema.parse(body)

        return c.json(body, 201)
      } catch (err) {
        routeLogger.error({ channelId, codec, quality, err }, 'failed to start live stream')
        const raw = err instanceof Error ? err.message : ''
        const message =
          raw === 'tuner_busy'
            ? 'all tuners are currently busy'
            : raw === 'max_live_sessions_reached'
              ? 'maximum concurrent live sessions reached'
              : raw === 'channel_not_found'
                ? 'channel not found'
                : 'failed to start live stream'
        const status = raw === 'channel_not_found' ? 404 : 503
        return c.json(
          { error: { code: 'STREAM_START_FAILED', message } },
          status,
          status === 503 ? { 'Retry-After': '2' } : undefined
        )
      }
    }
  )
  .post('/recording/:recordingId', zValidator('param', StartRecordingStreamParamSchema), async (c) => {
    const { recordingId } = c.req.valid('param')
    const auth = c.get('auth')

    const row = await prisma.recording.findUnique({ where: { id: recordingId } })
    if (!row) {
      return c.json({ error: { code: 'RECORDING_NOT_FOUND', message: 'recording not found' } }, 404)
    }
    if (!row.filePath) {
      return c.json({ error: { code: 'RECORDING_FILE_MISSING', message: 'recording file is not available' } }, 422)
    }

    const safePath = await resolveSafeRecordingPath(row.filePath)
    if (!safePath) {
      routeLogger.warn({ recordingId }, 'recording file missing or outside RECORDINGS_DIR')
      return c.json({ error: { code: 'RECORDING_FILE_NOT_FOUND', message: 'recording file not found on disk' } }, 404)
    }

    try {
      const { sessionId, playlistUrl } = await streamManager.acquireRecording(recordingId, safePath, {
        userId: auth?.user.id ?? null,
        authSessionId: auth?.session.id ?? null
      })

      const body = {
        sessionId,
        playlistUrl
      } satisfies StartStreamResponse

      StartStreamResponseSchema.parse(body)

      return c.json(body, 201)
    } catch (err) {
      routeLogger.error({ recordingId, err }, 'failed to start recording stream')
      return c.json({ error: { code: 'STREAM_START_FAILED', message: 'failed to start recording stream' } }, 503, {
        'Retry-After': '2'
      })
    }
  })
  .delete('/:sessionId', zValidator('param', SessionParamSchema), (c) => {
    const { sessionId } = c.req.valid('param')
    const auth = c.get('auth')
    const result = streamManager.release(sessionId, auth ? { userId: auth.user.id, role: auth.user.role } : undefined)
    if (result === 'forbidden') {
      return c.json({ error: { code: 'FORBIDDEN', message: 'cannot release another user stream session' } }, 403)
    }
    return new Response(null, { status: 204 })
  })
  .get('/:sessionId/info', zValidator('param', SessionParamSchema), async (c) => {
    const { sessionId } = c.req.valid('param')

    const initial = streamManager.getStreamInfo(sessionId)
    if (initial === null) {
      return c.json({ error: { code: 'SESSION_NOT_FOUND', message: 'stream session not found' } }, 404)
    }

    return streamSSE(c, async (stream) => {
      const signal = c.req.raw.signal
      while (!stream.aborted && !signal.aborted) {
        const current = streamManager.getStreamInfo(sessionId)
        if (current === null) break
        try {
          await stream.writeSSE({ data: JSON.stringify(current) })
        } catch {
          break
        }
        await stream.sleep(1_000)
      }
    })
  })
  .get('/:sessionId/stream.ts', zValidator('param', SessionParamSchema), (c) => {
    const { sessionId } = c.req.valid('param')
    const handle = streamManager.getSessionHandle(sessionId)
    if (!handle || !handle.mpegts) {
      return c.json({ error: { code: 'SESSION_NOT_FOUND', message: 'mpegts stream session not found' } }, 404)
    }

    const body = handle.mpegts.subscribe(() => handle.touch())
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'video/mp2t',
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer'
      }
    })
  })
  .get('/:sessionId/playlist.m3u8', zValidator('param', SessionParamSchema), async (c) => {
    const { sessionId } = c.req.valid('param')

    const handle = streamManager.getSessionHandle(sessionId)
    if (!handle) {
      return c.json({ error: { code: 'SESSION_NOT_FOUND', message: 'stream session not found' } }, 404)
    }

    if (handle.llHls) {
      const msnRaw = c.req.query('_HLS_msn')
      const partRaw = c.req.query('_HLS_part')
      let blocking: { msn: number; part?: number } | undefined
      if (msnRaw !== undefined) {
        const msn = Number.parseInt(msnRaw, 10)
        if (!Number.isNaN(msn) && msn >= 0) {
          const part = partRaw !== undefined ? Number.parseInt(partRaw, 10) : undefined
          blocking = {
            msn,
            ...(part !== undefined && !Number.isNaN(part) && part >= 0 ? { part } : {})
          }
        }
      }
      const playlist = await handle.llHls.getPlaylist(blocking, c.req.raw.signal)
      handle.touch()
      if (!playlist) {
        return c.json({ error: { code: 'PLAYLIST_NOT_READY', message: 'playlist not yet available' } }, 503, {
          'Retry-After': '1'
        })
      }
      return new Response(playlist, {
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Content-Length': String(Buffer.byteLength(playlist)),
          'Cache-Control': 'private, no-store',
          'Referrer-Policy': 'no-referrer'
        }
      })
    }

    const file = Bun.file(path.join(handle.outputDir, 'playlist.m3u8'))
    if (!(await file.exists())) {
      return c.json({ error: { code: 'PLAYLIST_NOT_READY', message: 'playlist not yet available' } }, 503, {
        'Retry-After': '1'
      })
    }

    return new Response(file, {
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(file.size),
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer'
      }
    })
  })
  .get('/:sessionId/:segment', zValidator('param', SegmentParamSchema), async (c) => {
    const { sessionId, segment } = c.req.valid('param')

    const handle = streamManager.getSessionHandle(sessionId)
    if (!handle) {
      return c.json({ error: { code: 'SESSION_NOT_FOUND', message: 'stream session not found' } }, 404)
    }

    if (handle.llHls) {
      let bytes: Uint8Array | null = null
      if (segment === 'init.mp4') {
        bytes = handle.llHls.getInitSegment()
      } else if (segment.startsWith('seg.')) {
        const msn = Number.parseInt(segment.slice(4, -4), 10)
        bytes = handle.llHls.getSegment(msn)
      } else if (segment.startsWith('part.')) {
        const parts = segment.slice(5, -4).split('.')
        const msn = Number.parseInt(parts[0] ?? '', 10)
        const partIdx = Number.parseInt(parts[1] ?? '', 10)
        if (!Number.isNaN(msn) && !Number.isNaN(partIdx)) {
          bytes = await handle.llHls.getPart(msn, partIdx, c.req.raw.signal)
          handle.touch()
        }
      }
      if (!bytes) {
        return c.json({ error: { code: 'SEGMENT_NOT_FOUND', message: 'segment not found' } }, 404)
      }
      return new Response(Buffer.from(bytes), {
        status: 200,
        headers: {
          'Content-Type': segmentContentType(segment),
          'Content-Length': String(bytes.byteLength),
          'Cache-Control': 'private, max-age=6',
          'Referrer-Policy': 'no-referrer'
        }
      })
    }

    const file = Bun.file(path.join(handle.outputDir, segment))
    if (!(await file.exists())) {
      return c.json({ error: { code: 'SEGMENT_NOT_FOUND', message: 'segment not found' } }, 404)
    }

    return buildFileResponse(file, segmentContentType(segment), c.req.header('range'))
  })

export default streamsRoute

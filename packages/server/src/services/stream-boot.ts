// Session types and FFmpeg boot helpers for live and VOD stream sessions.
// The stream manager owns session/lease state and injects it here through BootHooks.

import { mkdir, utimes } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { buildRecordingHlsArgs, type Codec, type HwAccel, type Quality, resolutionFor } from '@server/lib/ffmpeg'
import { logger } from '@server/lib/logger'
import type { StreamMode } from '@server/schemas/stream.dto'
import type { LlHlsMuxer } from '@server/services/ll-hls-muxer'
import { mirakcClient } from '@server/services/mirakc-client'
import type { MpegtsHub } from '@server/services/mpegts-hub'
import { rmDir, VOD_COMPLETE_MARKER, vodCacheDirFor } from '@server/services/stream-storage'
import { startFileTranscoder, startTranscoder, type TranscoderHandle } from '@server/services/transcoder'

export type SessionKey = `${string}|${'avc' | 'hevc'}|${'low' | 'mid' | 'high'}|${StreamMode}` | `recording|${string}`

export function liveSessionKey(channelId: string, codec: Codec, quality: Quality, mode: StreamMode): SessionKey {
  return `${channelId}|${codec}|${quality}|${mode}` as SessionKey
}

export function recordingSessionKey(recordingId: string): SessionKey {
  return `recording|${recordingId}` as SessionKey
}

export type Session = {
  kind: 'live' | 'recording'
  key: SessionKey
  transcodeId: string
  channelId: string
  codec: Codec
  quality: Quality
  mode: StreamMode
  resolution: string
  outputDir: string
  handle: TranscoderHandle | null
  llHls: LlHlsMuxer | null
  mpegts: MpegtsHub | null
  /** True once a VOD HLS transcode has written its .complete marker to disk. */
  isVodComplete: boolean
  leaseIds: Set<string>
  idleTimer: ReturnType<typeof setTimeout> | null
  createdAt: number
  lastAccessAt: number
}

/** Callbacks into the stream manager's session index. */
export type BootHooks = {
  /** Publish a ready session to the index and make sure the watchdog is running. */
  register: (session: Session) => void
  /** Whether `session` is still the indexed session for its key. */
  isCurrent: (session: Session) => boolean
  teardown: (session: Session, dropLeases: boolean) => void
}

type BootDeps = {
  startTranscoder: typeof startTranscoder
  startFileTranscoder: typeof startFileTranscoder
}

const defaultBootDeps: BootDeps = { startTranscoder, startFileTranscoder }
let bootDeps: BootDeps = defaultBootDeps

/** Test seam: replace the FFmpeg spawners. Pass null to restore the real ones. */
export function _setBootDepsForTests(deps: Partial<BootDeps> | null): void {
  bootDeps = deps ? { ...defaultBootDeps, ...deps } : defaultBootDeps
}

const bootLogger = logger.child({ module: 'stream-boot' })

const VOD_CODEC: Codec = 'avc'
const VOD_QUALITY: Quality = 'mid'

function clearIdleTimer(session: Session): void {
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
}

export async function bootLiveSession(
  channelId: string,
  codec: Codec,
  quality: Quality,
  mode: StreamMode,
  hooks: BootHooks
): Promise<Session> {
  const key = liveSessionKey(channelId, codec, quality, mode)
  const transcodeId = crypto.randomUUID()
  const outputDir = path.join(env.HLS_DIR, transcodeId)
  const resolution = resolutionFor(quality)
  const usesDiskDir = mode === 'hls' || mode === 'hls-low'

  bootLogger.info({ transcodeId, channelId, codec, quality, mode, outputDir }, 'starting new live session')

  if (usesDiskDir) {
    await mkdir(outputDir, { recursive: true })
  }

  const hwAccel = env.HW_ACCEL_TYPE
  let handle: TranscoderHandle

  if (env.MIRAKC_MOCK_STREAM) {
    let openResult: Awaited<ReturnType<typeof mirakcClient.openLiveStream>>
    try {
      openResult = await mirakcClient.openLiveStream(channelId)
    } catch (err) {
      if (usesDiskDir) await rmDir(outputDir)
      throw err
    }
    try {
      handle = bootDeps.startTranscoder({
        sessionId: transcodeId,
        outputDir,
        source: openResult.stream,
        cancelSource: openResult.cancel,
        hwAccel,
        codec,
        quality,
        mode
      })
    } catch (err) {
      await openResult.cancel()
      if (usesDiskDir) await rmDir(outputDir)
      throw err
    }
  } else {
    // Direct HTTP input to mirakc — avoids Bun stdin pipe overhead.
    try {
      handle = bootDeps.startTranscoder({
        sessionId: transcodeId,
        outputDir,
        inputUrl: mirakcClient.getLiveStreamUrl(channelId),
        hwAccel,
        codec,
        quality,
        mode
      })
    } catch (err) {
      if (usesDiskDir) await rmDir(outputDir)
      throw err
    }
  }

  try {
    await handle.waitForPlaylist(15_000)
  } catch (err) {
    bootLogger.error({ transcodeId, channelId, codec, quality, mode, err }, 'live startup failed — tearing down')
    await handle.abort()
    if (usesDiskDir) await rmDir(outputDir)
    throw err
  }

  const now = Date.now()
  const session: Session = {
    kind: 'live',
    key,
    transcodeId,
    channelId,
    codec,
    quality,
    mode,
    resolution,
    outputDir,
    handle,
    llHls: handle.llHls ?? null,
    mpegts: handle.mpegts ?? null,
    isVodComplete: false,
    leaseIds: new Set(),
    idleTimer: null,
    createdAt: now,
    lastAccessAt: now
  }

  hooks.register(session)
  bootLogger.info({ transcodeId, channelId, codec, quality, mode }, 'live session ready')

  handle.exited.then(async (code) => {
    if (!hooks.isCurrent(session)) return
    bootLogger.warn({ transcodeId, channelId, codec, quality, mode, code }, 'live ffmpeg exited — removing session')
    clearIdleTimer(session)
    if (usesDiskDir) await rmDir(outputDir)
    hooks.teardown(session, true)
  })

  return session
}

function newVodSession(recordingId: string, handle: TranscoderHandle | null, complete: boolean): Session {
  const now = Date.now()
  return {
    kind: 'recording',
    key: recordingSessionKey(recordingId),
    transcodeId: recordingId,
    channelId: recordingId,
    codec: VOD_CODEC,
    quality: VOD_QUALITY,
    mode: 'hls',
    resolution: resolutionFor(VOD_QUALITY),
    outputDir: vodCacheDirFor(recordingId),
    handle,
    llHls: null,
    mpegts: null,
    isVodComplete: complete,
    leaseIds: new Set(),
    idleTimer: null,
    createdAt: now,
    lastAccessAt: now
  }
}

/** Open a zero-FFmpeg session over an already-complete persistent VOD HLS cache. */
export async function openCachedVodSession(recordingId: string, hooks: BootHooks): Promise<Session> {
  const session = newVodSession(recordingId, null, true)
  const touchDate = new Date()
  await utimes(session.outputDir, touchDate, touchDate).catch(() => {})
  hooks.register(session)
  bootLogger.info(
    { recordingId, outputDir: session.outputDir },
    'serving recording playback from persistent VOD HLS cache'
  )
  return session
}

/** Start a fresh VOD HLS transcode into the persistent cache directory. */
export async function startVodTranscodeSession(
  recordingId: string,
  filePath: string,
  hooks: BootHooks
): Promise<Session> {
  const outputDir = vodCacheDirFor(recordingId)
  const completeMarker = path.join(outputDir, VOD_COMPLETE_MARKER)
  const hwAccel: HwAccel = env.HW_ACCEL_TYPE

  await rmDir(outputDir)
  await mkdir(outputDir, { recursive: true })

  bootLogger.info({ recordingId, outputDir }, 'starting VOD HLS transcode to persistent disk cache')

  const args = buildRecordingHlsArgs({
    inputPath: filePath,
    outputDir,
    codec: VOD_CODEC,
    quality: VOD_QUALITY,
    hwAccel
  })

  let handle: TranscoderHandle
  try {
    handle = bootDeps.startFileTranscoder({ sessionId: recordingId, outputDir, args })
  } catch (err) {
    await rmDir(outputDir)
    throw err
  }

  try {
    await handle.waitForPlaylist(60_000)
  } catch (err) {
    bootLogger.error({ recordingId, err }, 'recording playlist_timeout — tearing down')
    await handle.abort()
    await rmDir(outputDir)
    throw err
  }

  const session = newVodSession(recordingId, handle, false)
  hooks.register(session)
  bootLogger.info({ recordingId }, 'recording playback session ready')

  handle.exited.then(async (code) => {
    // A session that was killed/invalidated must not resurrect its cache directory.
    if (!hooks.isCurrent(session)) return

    if (code === 0) {
      await Bun.write(completeMarker, new Date().toISOString()).catch((err) => {
        bootLogger.warn({ recordingId, err }, 'failed to write VOD .complete marker')
      })
      session.isVodComplete = true
      session.handle = null
      clearIdleTimer(session)
      bootLogger.info({ recordingId }, 'recording VOD transcode completed and cached on disk')
      // Active viewers keep streaming; with none left, drop memory only and keep the cache on disk.
      if (session.leaseIds.size === 0) hooks.teardown(session, false)
      return
    }

    bootLogger.warn({ recordingId, code }, 'recording ffmpeg exited non-zero — removing partial cache')
    clearIdleTimer(session)
    await rmDir(outputDir)
    hooks.teardown(session, true)
  })

  return session
}

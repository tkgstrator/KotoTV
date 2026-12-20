// Session types and FFmpeg boot helpers for live and VOD stream sessions.
// The stream manager owns session/lease state and injects it here through BootHooks.

import { mkdir, utimes } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { buildRecordingHlsArgs, type Codec, type HwAccel, type Quality, resolutionFor } from '@server/lib/ffmpeg'
import { audioVariantSuffix, DEFAULT_AUDIO_SELECTION } from '@server/lib/ffmpeg-audio'
import { logger } from '@server/lib/logger'
import type { StreamMode } from '@server/schemas/stream.dto'
import type { LlHlsMuxer } from '@server/services/ll-hls-muxer'
import { mirakcClient } from '@server/services/mirakc-client'
import type { MpegtsHub } from '@server/services/mpegts-hub'
import type { AudioSelection } from '@server/services/recording-types'
import {
  parseCacheDirName,
  rmDir,
  serializeVodMarker,
  VOD_COMPLETE_MARKER,
  type VodFingerprint,
  vodCacheDirFor,
  vodCacheDirName
} from '@server/services/stream-storage'
import { startFileTranscoder, startTranscoder, type TranscoderHandle } from '@server/services/transcoder'

/** `<channelId>|<codec>|<quality>|<mode>[_a<i>_<m>]`, `recording|<cacheDirName>` or `chase|<cacheDirName>`. */
export type SessionKey = `${string}|${string}`
export type SessionKind = 'live' | 'recording' | 'chase'

const RECORDING_PREFIX = 'recording|'
const CHASE_PREFIX = 'chase|'

export function liveSessionKey(
  channelId: string,
  codec: Codec,
  quality: Quality,
  mode: StreamMode,
  audio?: Partial<AudioSelection>
): SessionKey {
  return `${channelId}|${codec}|${quality}|${mode}${audioVariantSuffix(audio)}`
}

export function recordingSessionKey(recordingId: string, audio?: Partial<AudioSelection>): SessionKey {
  return `${RECORDING_PREFIX}${vodCacheDirName(recordingId, audio)}`
}

export function chaseSessionKey(recordingId: string, audio?: Partial<AudioSelection>): SessionKey {
  return `${CHASE_PREFIX}${vodCacheDirName(recordingId, audio)}`
}

/** Classify a key. Every `recording|` / `chase|` check MUST go through this (chase is never live). */
export function sessionKindOfKey(key: string): SessionKind {
  if (key.startsWith(RECORDING_PREFIX)) return 'recording'
  if (key.startsWith(CHASE_PREFIX)) return 'chase'
  return 'live'
}

/** Exact cache dir name of a `recording|` / `chase|` key; null for live keys. */
export function cacheDirNameOfKey(key: string): string | null {
  const kind = sessionKindOfKey(key)
  if (kind === 'live') return null
  return key.slice(kind === 'recording' ? RECORDING_PREFIX.length : CHASE_PREFIX.length)
}

/** Recording id of a `recording|` / `chase|` key; null for live keys. */
export function recordingIdOfKey(key: string): string | null {
  const dirName = cacheDirNameOfKey(key)
  return dirName === null ? null : parseCacheDirName(dirName).recordingId
}

export type Session = {
  kind: SessionKind
  key: SessionKey
  /** Recording id for VOD / chase sessions; null for live. */
  recordingId: string | null
  audio: AudioSelection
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
  /** Session state changed without (de)registration (e.g. VOD finished): re-evaluate activity. */
  changed?: (session: Session) => void
}

export type BootDeps = {
  startTranscoder: typeof startTranscoder
  startFileTranscoder: typeof startFileTranscoder
}

const defaultBootDeps: BootDeps = { startTranscoder, startFileTranscoder }
let bootDeps: BootDeps = defaultBootDeps

/** Test seam: replace the FFmpeg spawners. Pass null to restore the real ones. */
export function _setBootDepsForTests(deps: Partial<BootDeps> | null): void {
  bootDeps = deps ? { ...defaultBootDeps, ...deps } : defaultBootDeps
}

/** Current FFmpeg spawners (stream-chase shares the test seam). */
export function bootSpawners(): BootDeps {
  return bootDeps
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
  hooks: BootHooks,
  audio: AudioSelection = DEFAULT_AUDIO_SELECTION
): Promise<Session> {
  const key = liveSessionKey(channelId, codec, quality, mode, audio)
  const audioOpts = {
    audioTrackIndex: audio.audioTrackIndex,
    dualMonoMode: audio.dualMonoMode,
    enableAacDualMono: !env.MIRAKC_MOCK_STREAM
  }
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
        mode,
        ...audioOpts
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
        mode,
        ...audioOpts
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
    recordingId: null,
    audio,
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

function newVodSession(
  recordingId: string,
  audio: AudioSelection,
  handle: TranscoderHandle | null,
  complete: boolean
): Session {
  const now = Date.now()
  const dirName = vodCacheDirName(recordingId, audio)
  return {
    kind: 'recording',
    key: recordingSessionKey(recordingId, audio),
    recordingId,
    audio,
    transcodeId: dirName,
    channelId: recordingId,
    codec: VOD_CODEC,
    quality: VOD_QUALITY,
    mode: 'hls',
    resolution: resolutionFor(VOD_QUALITY),
    outputDir: vodCacheDirFor(dirName),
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
export async function openCachedVodSession(
  recordingId: string,
  hooks: BootHooks,
  audio: AudioSelection = DEFAULT_AUDIO_SELECTION
): Promise<Session> {
  const session = newVodSession(recordingId, audio, null, true)
  const touchDate = new Date()
  await utimes(session.outputDir, touchDate, touchDate).catch(() => {})
  hooks.register(session)
  bootLogger.info(
    { recordingId, outputDir: session.outputDir },
    'serving recording playback from persistent VOD HLS cache'
  )
  return session
}

export type VodBootOptions = {
  audio?: AudioSelection
  /** Emit `-dual_mono_mode` (probed track is AAC or probe unavailable). */
  enableAacDualMono?: boolean
  /** Source fingerprint persisted in the JSON `.complete` marker. */
  fingerprint?: VodFingerprint | null
}

/** Start a fresh VOD HLS transcode into the persistent cache directory of the audio variant. */
export async function startVodTranscodeSession(
  recordingId: string,
  filePath: string,
  hooks: BootHooks,
  opts: VodBootOptions = {}
): Promise<Session> {
  const audio = opts.audio ?? DEFAULT_AUDIO_SELECTION
  const outputDir = vodCacheDirFor(vodCacheDirName(recordingId, audio))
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
    hwAccel,
    audioTrackIndex: audio.audioTrackIndex,
    dualMonoMode: audio.dualMonoMode,
    enableAacDualMono: opts.enableAacDualMono ?? false
  })

  let handle: TranscoderHandle
  try {
    handle = bootDeps.startFileTranscoder({ sessionId: vodCacheDirName(recordingId, audio), outputDir, args })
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

  const session = newVodSession(recordingId, audio, handle, false)
  hooks.register(session)
  bootLogger.info({ recordingId }, 'recording playback session ready')

  handle.exited.then(async (code) => {
    // A session that was killed/invalidated must not resurrect its cache directory.
    if (!hooks.isCurrent(session)) return

    if (code === 0) {
      await Bun.write(completeMarker, serializeVodMarker(opts.fingerprint ?? null)).catch((err) => {
        bootLogger.warn({ recordingId, err }, 'failed to write VOD .complete marker')
      })
      session.isVodComplete = true
      session.handle = null
      clearIdleTimer(session)
      hooks.changed?.(session)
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

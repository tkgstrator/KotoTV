// Stream manager: shared transcode sessions, per-viewer capability leases,
// idle timeouts, and persistent VOD HLS disk cache under RECORDINGS_DIR/.hls-cache.

import { mkdir, readdir, rm, stat, utimes } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import {
  buildRecordingHlsArgs,
  type Codec,
  type HwAccel,
  QUALITY_PRESETS,
  type Quality,
  resolutionFor
} from '@server/lib/ffmpeg'
import { logger } from '@server/lib/logger'
import type { StreamInfo, StreamMode } from '@server/schemas/stream.dto'
import type { LlHlsMuxer } from '@server/services/ll-hls-muxer'
import { assertValidChannelId, mirakcClient } from '@server/services/mirakc-client'
import type { MpegtsHub } from '@server/services/mpegts-hub'
import { startFileTranscoder, startTranscoder, type TranscoderHandle } from '@server/services/transcoder'

// ---------------------------------------------------------------------------
// Types & indexes
// ---------------------------------------------------------------------------

type SessionKey = `${string}|${'avc' | 'hevc'}|${'low' | 'mid' | 'high'}|${StreamMode}` | `recording|${string}`

function liveSessionKey(channelId: string, codec: Codec, quality: Quality, mode: StreamMode): SessionKey {
  return `${channelId}|${codec}|${quality}|${mode}` as SessionKey
}

function recordingSessionKey(recordingId: string): SessionKey {
  return `recording|${recordingId}` as SessionKey
}

export type LeaseOwner = {
  userId: string | null
  authSessionId: string | null
}

type Lease = {
  leaseId: string
  key: SessionKey
  userId: string | null
  authSessionId: string | null
  createdAt: number
  lastAccessAt: number
}

type Session = {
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

/** Shared transcode session index: SessionKey -> Session */
const byKey = new Map<SessionKey, Session>()
/** External per-viewer capability token index: leaseId -> Lease */
const leases = new Map<string, Lease>()
/** Concurrent acquire coalescing per SessionKey */
const pending = new Map<SessionKey, Promise<Session>>()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VOD_COMPLETE_MARKER = '.complete'

const managerLogger = logger.child({ module: 'stream-manager' })

function vodCacheRoot(): string {
  return path.join(env.RECORDINGS_DIR, '.hls-cache')
}

function vodCacheDirFor(recordingId: string): string {
  return path.join(vodCacheRoot(), recordingId)
}

function activeLiveSessionCount(): number {
  let count = 0
  for (const s of byKey.values()) {
    if (s.kind === 'live') count++
  }
  for (const k of pending.keys()) {
    if (!k.startsWith('recording|')) count++
  }
  return count
}

function issueLease(
  session: Session,
  owner?: LeaseOwner
): { sessionId: string; playlistUrl: string; mode: StreamMode } {
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
  const now = Date.now()
  const leaseId = crypto.randomUUID()
  const lease: Lease = {
    leaseId,
    key: session.key,
    userId: owner?.userId ?? null,
    authSessionId: owner?.authSessionId ?? null,
    createdAt: now,
    lastAccessAt: now
  }
  leases.set(leaseId, lease)
  session.leaseIds.add(leaseId)
  session.lastAccessAt = now

  const playlistUrl =
    session.mode === 'mpegts' ? `/api/streams/${leaseId}/stream.ts` : `/api/streams/${leaseId}/playlist.m3u8`

  return {
    sessionId: leaseId,
    playlistUrl,
    mode: session.mode
  }
}

function detachLease(leaseId: string): void {
  const lease = leases.get(leaseId)
  if (!lease) return
  leases.delete(leaseId)

  const session = byKey.get(lease.key)
  if (!session) return

  session.leaseIds.delete(leaseId)
  managerLogger.debug(
    {
      leaseId,
      transcodeId: session.transcodeId,
      channelId: session.channelId,
      viewerCount: session.leaseIds.size
    },
    'viewer lease released'
  )

  if (session.leaseIds.size > 0) return

  // Completed VOD sessions have no running FFmpeg process; drop in-memory tracking
  // immediately while preserving the on-disk .hls-cache directory for instant replay.
  if (session.kind === 'recording' && session.isVodComplete) {
    teardownSession(session, false)
    return
  }

  if (session.idleTimer !== null) return

  session.idleTimer = setTimeout(async () => {
    session.idleTimer = null
    if (session.leaseIds.size > 0) return
    managerLogger.info(
      { transcodeId: session.transcodeId, channelId: session.channelId, kind: session.kind },
      'idle timer fired — shutting down session'
    )
    await killSession(session)
  }, env.HLS_IDLE_KILL_MS)
}

// ---------------------------------------------------------------------------
// Orphan cleanup (awaited once at server startup before Bun.serve)
// ---------------------------------------------------------------------------

async function cleanOrphanSessions(): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(env.HLS_DIR)
  } catch {
    return
  }

  const activeDirs = new Set([...byKey.values()].map((s) => path.basename(s.outputDir)))
  const orphans = entries.filter((name) => UUID_RE.test(name) && !activeDirs.has(name))
  if (orphans.length === 0) return

  await Promise.all(
    orphans.map(async (name) => {
      const dir = path.join(env.HLS_DIR, name)
      try {
        await rm(dir, { recursive: true, force: true })
        managerLogger.info({ dir }, 'cleaned orphan HLS session dir')
      } catch (err) {
        managerLogger.warn({ dir, err }, 'failed to remove orphan HLS session dir')
      }
    })
  )

  managerLogger.info({ count: orphans.length }, 'orphan HLS cleanup complete')
}

// ---------------------------------------------------------------------------
// VOD disk cache LRU eviction
// ---------------------------------------------------------------------------

async function dirSizeBytes(dir: string): Promise<number> {
  let files: string[]
  try {
    files = await readdir(dir)
  } catch {
    return 0
  }
  let total = 0
  await Promise.all(
    files.map(async (name) => {
      try {
        const s = await stat(path.join(dir, name))
        total += s.size
      } catch {
        // ignore concurrent deletion
      }
    })
  )
  return total
}

async function evictVodCacheIfNeeded(excludeRecordingId?: string): Promise<void> {
  const root = vodCacheRoot()
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return
  }

  const maxBytes = env.VOD_CACHE_MAX_GB * 1024 * 1024 * 1024
  const items: Array<{ name: string; dir: string; mtimeMs: number; size: number; inUse: boolean }> = []

  await Promise.all(
    entries.map(async (name) => {
      const dir = path.join(root, name)
      try {
        const st = await stat(dir)
        if (!st.isDirectory()) return
        const size = await dirSizeBytes(dir)
        const key = recordingSessionKey(name)
        const inUse = name === excludeRecordingId || byKey.has(key) || pending.has(key)
        items.push({ name, dir, mtimeMs: st.mtimeMs, size, inUse })
      } catch {
        // ignore disappeared entries
      }
    })
  )

  let totalBytes = items.reduce((sum, item) => sum + item.size, 0)
  if (totalBytes <= maxBytes) return

  // Evict least-recently-used idle cache directories first.
  const evictable = items.filter((item) => !item.inUse).sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const item of evictable) {
    if (totalBytes <= maxBytes) break
    await rmDir(item.dir)
    totalBytes -= item.size
    managerLogger.info(
      { recordingId: item.name, freedMB: Math.round(item.size / 1024 / 1024) },
      'evicted LRU VOD HLS cache directory'
    )
  }
}

// ---------------------------------------------------------------------------
// HLS tmpfs size monitor — periodic check every 60 s
// ---------------------------------------------------------------------------

const HLS_SIZE_WARN_BYTES = 400 * 1024 * 1024
let sizeMonitorTimer: ReturnType<typeof setInterval> | null = null

async function checkHlsDirSize(): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(env.HLS_DIR)
  } catch {
    return
  }

  let totalBytes = 0
  await Promise.all(
    entries.map(async (name) => {
      totalBytes += await dirSizeBytes(path.join(env.HLS_DIR, name))
    })
  )

  if (totalBytes > HLS_SIZE_WARN_BYTES) {
    managerLogger.warn(
      { totalMB: Math.round(totalBytes / 1024 / 1024), limitMB: Math.round(HLS_SIZE_WARN_BYTES / 1024 / 1024) },
      'HLS_DIR approaching tmpfs capacity limit'
    )
  } else {
    managerLogger.debug({ totalMB: Math.round(totalBytes / 1024 / 1024) }, 'HLS_DIR size check OK')
  }
}

function startSizeMonitor(): void {
  if (sizeMonitorTimer !== null) return
  sizeMonitorTimer = setInterval(() => {
    void checkHlsDirSize()
  }, 60_000)
  sizeMonitorTimer.unref?.()
}

function stopSizeMonitor(): void {
  if (sizeMonitorTimer === null) return
  clearInterval(sizeMonitorTimer)
  sizeMonitorTimer = null
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const streamManager = {
  cleanOrphanSessions,

  /**
   * Acquire (or join) a live transcode session and issue a unique per-viewer leaseId.
   */
  async acquireLive(
    channelId: string,
    codec: Codec,
    quality: Quality,
    owner?: LeaseOwner,
    mode: StreamMode = 'hls'
  ): Promise<{ sessionId: string; playlistUrl: string; mode: StreamMode }> {
    const safeChannelId = assertValidChannelId(channelId)
    const key = liveSessionKey(safeChannelId, codec, quality, mode)

    const existing = byKey.get(key)
    if (existing) {
      return issueLease(existing, owner)
    }

    const inFlight = pending.get(key)
    if (inFlight) {
      const session = await inFlight
      return issueLease(session, owner)
    }

    if (activeLiveSessionCount() >= env.MAX_LIVE_SESSIONS) {
      throw new Error('max_live_sessions_reached')
    }

    const bootPromise = bootLiveSession(safeChannelId, codec, quality, mode)
    pending.set(key, bootPromise)
    let session: Session
    try {
      session = await bootPromise
    } finally {
      pending.delete(key)
    }

    return issueLease(session, owner)
  },

  /**
   * Acquire (or join) a VOD HLS session backed by persistent disk cache under RECORDINGS_DIR/.hls-cache.
   */
  async acquireRecording(
    recordingId: string,
    filePath: string,
    owner?: LeaseOwner
  ): Promise<{ sessionId: string; playlistUrl: string }> {
    const key = recordingSessionKey(recordingId)

    const existing = byKey.get(key)
    if (existing) {
      return issueLease(existing, owner)
    }

    const inFlight = pending.get(key)
    if (inFlight) {
      const session = await inFlight
      return issueLease(session, owner)
    }

    const bootPromise = bootRecordingSession(recordingId, filePath)
    pending.set(key, bootPromise)
    let session: Session
    try {
      session = await bootPromise
    } finally {
      pending.delete(key)
    }

    return issueLease(session, owner)
  },

  /**
   * Release a per-viewer lease. Enforces ownership when auth is active.
   * Returns 'forbidden' if requester does not own the lease; 'ok' otherwise (idempotent).
   */
  release(leaseId: string, requester?: { userId: string; role: string }): 'ok' | 'forbidden' {
    const lease = leases.get(leaseId)
    if (!lease) return 'ok'

    if (lease.userId !== null && requester && requester.role !== 'admin' && lease.userId !== requester.userId) {
      return 'forbidden'
    }

    detachLease(leaseId)
    return 'ok'
  },

  /** Immediately revoke all active stream leases owned by a user (on disable/delete/password reset). */
  revokeUserLeases(userId: string): void {
    for (const lease of [...leases.values()]) {
      if (lease.userId === userId) {
        detachLease(lease.leaseId)
      }
    }
  },

  /** Immediately revoke all active stream leases tied to a specific auth session (on logout/revoke). */
  revokeAuthSessionLeases(authSessionId: string): void {
    for (const lease of [...leases.values()]) {
      if (lease.authSessionId === authSessionId) {
        detachLease(lease.leaseId)
      }
    }
  },

  /** Remove cached VOD HLS files when a recording is deleted. */
  async invalidateRecordingCache(recordingId: string): Promise<void> {
    const key = recordingSessionKey(recordingId)
    const active = byKey.get(key)
    if (active) {
      if (active.idleTimer !== null) clearTimeout(active.idleTimer)
      await killSession(active, true)
    } else {
      await rmDir(vodCacheDirFor(recordingId))
    }
  },

  getStreamInfo(leaseId: string): StreamInfo | null {
    const lease = leases.get(leaseId)
    if (!lease) return null

    const session = byKey.get(lease.key)
    if (!session) return null

    const stats = session.handle?.getStats()
    const targetBitrate = QUALITY_PRESETS[session.quality].bitrate
    const bitrate = stats && stats.bitrateKbps > 0 ? stats.bitrateKbps : targetBitrate

    return {
      codec: session.codec,
      resolution: session.resolution,
      bitrate,
      fps: stats && stats.fps > 0 ? stats.fps : QUALITY_PRESETS[session.quality].fps,
      hwAccel: env.HW_ACCEL_TYPE,
      viewerCount: session.leaseIds.size,
      droppedFrames: stats?.droppedFrames ?? 0,
      bufferSec: 0
    }
  },

  async shutdownAll(): Promise<void> {
    const sessions = [...byKey.values()]
    managerLogger.info({ count: sessions.length }, 'shutting down all sessions')

    stopWatchdog()
    stopSizeMonitor()

    await Promise.all(
      sessions.map(async (session) => {
        if (session.idleTimer !== null) clearTimeout(session.idleTimer)
        await killSession(session)
      })
    )
    leases.clear()
  },

  getSessionDir(leaseId: string): string | null {
    const lease = leases.get(leaseId)
    if (!lease) return null
    const session = byKey.get(lease.key)
    if (!session) return null
    const now = Date.now()
    lease.lastAccessAt = now
    session.lastAccessAt = now
    return session.outputDir
  },

  getSessionHandle(leaseId: string): {
    mode: StreamMode
    outputDir: string
    llHls: LlHlsMuxer | null
    mpegts: MpegtsHub | null
    touch: () => void
  } | null {
    const lease = leases.get(leaseId)
    if (!lease) return null
    const session = byKey.get(lease.key)
    if (!session) return null
    const touch = () => {
      const now = Date.now()
      lease.lastAccessAt = now
      session.lastAccessAt = now
    }
    touch()
    return {
      mode: session.mode,
      outputDir: session.outputDir,
      llHls: session.llHls,
      mpegts: session.mpegts,
      touch
    }
  }
}

// ---------------------------------------------------------------------------
// Access watchdog
// ---------------------------------------------------------------------------

let watchdogTimer: ReturnType<typeof setInterval> | null = null

function startWatchdog(): void {
  if (watchdogTimer !== null) return
  watchdogTimer = setInterval(() => {
    void watchdogScan()
  }, env.HLS_WATCHDOG_INTERVAL_MS)
  watchdogTimer.unref?.()
  startSizeMonitor()
}

function stopWatchdog(): void {
  if (watchdogTimer === null) return
  clearInterval(watchdogTimer)
  watchdogTimer = null
}

async function watchdogScan(): Promise<void> {
  if (byKey.size === 0) {
    stopWatchdog()
    return
  }

  const now = Date.now()
  const threshold = env.HLS_ACCESS_TIMEOUT_MS

  // Expire stale per-viewer leases individually so one idle client does not
  // artificially inflate viewerCount for a shared session.
  for (const lease of [...leases.values()]) {
    if (now - lease.lastAccessAt > threshold) {
      managerLogger.debug({ leaseId: lease.leaseId }, 'watchdog: expiring stale viewer lease')
      detachLease(lease.leaseId)
    }
  }

  for (const session of [...byKey.values()]) {
    // Synchronous exit check replaces broken Promise.race zombie detection.
    if (session.handle?.hasExited()) {
      if (session.kind === 'recording' && session.isVodComplete) {
        // Expected: VOD finished encoding; keep serving until leases drain or timeout.
      } else {
        managerLogger.warn(
          { transcodeId: session.transcodeId, channelId: session.channelId, kind: session.kind },
          'watchdog: FFmpeg process already exited — cleaning up zombie session'
        )
        if (session.idleTimer !== null) {
          clearTimeout(session.idleTimer)
          session.idleTimer = null
        }
        await rmDir(session.outputDir)
        teardownSession(session, true)
        continue
      }
    }

    const idleMs = now - session.lastAccessAt
    if (idleMs <= threshold) continue

    managerLogger.warn(
      {
        transcodeId: session.transcodeId,
        channelId: session.channelId,
        kind: session.kind,
        viewerCount: session.leaseIds.size,
        idleSec: Math.round(idleMs / 1000)
      },
      'watchdog: no client access — releasing orphaned session'
    )

    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (session.kind === 'recording' && session.isVodComplete) {
      teardownSession(session, false)
    } else {
      await killSession(session)
    }
  }
}

// ---------------------------------------------------------------------------
// Session teardown & boot
// ---------------------------------------------------------------------------

async function killSession(session: Session, forceRemoveCache = false): Promise<void> {
  const { transcodeId, channelId, kind, outputDir, handle } = session

  if (handle) {
    try {
      await handle.abort()
    } catch (err) {
      managerLogger.warn({ transcodeId, channelId, kind, err }, 'error during handle.abort()')
    }
  }

  const shouldRemoveDir = kind === 'live' || forceRemoveCache || !session.isVodComplete
  if (shouldRemoveDir) {
    await rmDir(outputDir)
  }
  teardownSession(session, true)

  managerLogger.info({ transcodeId, channelId, kind, removedDir: shouldRemoveDir }, 'session torn down')
}

function teardownSession(session: Session, dropLeases: boolean): void {
  if (byKey.get(session.key) === session) {
    byKey.delete(session.key)
  }
  if (dropLeases) {
    for (const lid of session.leaseIds) {
      leases.delete(lid)
    }
    session.leaseIds.clear()
  }
}

async function rmDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true })
  } catch (err) {
    managerLogger.warn({ dir, err }, 'failed to remove session dir')
  }
}

async function bootLiveSession(
  channelId: string,
  codec: Codec,
  quality: Quality,
  mode: StreamMode = 'hls'
): Promise<Session> {
  const key = liveSessionKey(channelId, codec, quality, mode)
  const transcodeId = crypto.randomUUID()
  const outputDir = path.join(env.HLS_DIR, transcodeId)
  const resolution = resolutionFor(quality)
  const usesDiskDir = mode === 'hls' || mode === 'hls-low'

  managerLogger.info({ transcodeId, channelId, codec, quality, mode, outputDir }, 'starting new live session')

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
      handle = startTranscoder({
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
    const inputUrl = mirakcClient.getLiveStreamUrl(channelId)
    try {
      handle = startTranscoder({
        sessionId: transcodeId,
        outputDir,
        inputUrl,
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
    managerLogger.error({ transcodeId, channelId, codec, quality, mode, err }, 'live startup failed — tearing down')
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

  byKey.set(key, session)
  startWatchdog()

  managerLogger.info({ transcodeId, channelId, codec, quality, mode }, 'live session ready')

  handle.exited.then(async (code) => {
    if (byKey.get(key) !== session) return
    managerLogger.warn({ transcodeId, channelId, codec, quality, mode, code }, 'live ffmpeg exited — removing session')
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (usesDiskDir) await rmDir(outputDir)
    teardownSession(session, true)
  })

  return session
}

async function bootRecordingSession(recordingId: string, filePath: string): Promise<Session> {
  const key = recordingSessionKey(recordingId)
  const outputDir = vodCacheDirFor(recordingId)
  const completeMarker = path.join(outputDir, VOD_COMPLETE_MARKER)
  const playlistPath = path.join(outputDir, 'playlist.m3u8')

  const codec: Codec = 'avc'
  const quality: Quality = 'mid'
  const hwAccel: HwAccel = env.HW_ACCEL_TYPE
  const resolution = resolutionFor(quality)
  const now = Date.now()

  // Fast path: reuse completed persistent VOD HLS cache at 0ms.
  if ((await Bun.file(completeMarker).exists()) && (await Bun.file(playlistPath).exists())) {
    const touchDate = new Date()
    await utimes(outputDir, touchDate, touchDate).catch(() => {})

    const cachedSession: Session = {
      kind: 'recording',
      key,
      transcodeId: recordingId,
      channelId: recordingId,
      codec,
      quality,
      mode: 'hls',
      resolution,
      outputDir,
      handle: null,
      llHls: null,
      mpegts: null,
      isVodComplete: true,
      leaseIds: new Set(),
      idleTimer: null,
      createdAt: now,
      lastAccessAt: now
    }
    byKey.set(key, cachedSession)
    startWatchdog()
    managerLogger.info({ recordingId, outputDir }, 'serving recording playback from persistent VOD HLS cache')
    return cachedSession
  }

  // Evict stale LRU caches if over VOD_CACHE_MAX_GB before generating new HLS segments.
  await evictVodCacheIfNeeded(recordingId)
  await rmDir(outputDir)
  await mkdir(outputDir, { recursive: true })

  managerLogger.info({ recordingId, outputDir }, 'starting VOD HLS transcode to persistent disk cache')

  const args = buildRecordingHlsArgs({ inputPath: filePath, outputDir, codec, quality, hwAccel })

  let handle: TranscoderHandle
  try {
    handle = startFileTranscoder({ sessionId: recordingId, outputDir, args })
  } catch (err) {
    await rmDir(outputDir)
    throw err
  }

  try {
    await handle.waitForPlaylist(60_000)
  } catch (err) {
    managerLogger.error({ recordingId, err }, 'recording playlist_timeout — tearing down')
    await handle.abort()
    await rmDir(outputDir)
    throw err
  }

  const session: Session = {
    kind: 'recording',
    key,
    transcodeId: recordingId,
    channelId: recordingId,
    codec,
    quality,
    mode: 'hls',
    resolution,
    outputDir,
    handle,
    llHls: null,
    mpegts: null,
    isVodComplete: false,
    leaseIds: new Set(),
    idleTimer: null,
    createdAt: Date.now(),
    lastAccessAt: Date.now()
  }

  byKey.set(key, session)
  startWatchdog()

  managerLogger.info({ recordingId }, 'recording playback session ready')

  handle.exited.then(async (code) => {
    if (code === 0) {
      // Mark cache complete and DO NOT tear down active viewers!
      await Bun.write(completeMarker, new Date().toISOString()).catch((err) => {
        managerLogger.warn({ recordingId, err }, 'failed to write VOD .complete marker')
      })
      session.isVodComplete = true
      session.handle = null
      managerLogger.info({ recordingId }, 'recording VOD transcode completed and cached on disk')
      if (session.leaseIds.size === 0) {
        teardownSession(session, false)
      }
      return
    }

    if (byKey.get(key) !== session) return
    managerLogger.warn({ recordingId, code }, 'recording ffmpeg exited non-zero — removing partial cache')
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    await rmDir(outputDir)
    teardownSession(session, true)
  })

  return session
}

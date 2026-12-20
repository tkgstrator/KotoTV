// Shared in-memory state of the stream manager: session/lease indexes, lease lifecycle,
// session teardown and the access watchdog. Public API lives in stream-manager.ts.

import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import type { StreamMode } from '@server/schemas/stream.dto'
import { notifyEncodeActivityChanged } from '@server/services/encode-hooks'
import type { LlHlsMuxer } from '@server/services/ll-hls-muxer'
import type { MpegtsHub } from '@server/services/mpegts-hub'
import type { AudioSelection } from '@server/services/recording-types'
import {
  type BootHooks,
  cacheDirNameOfKey,
  recordingIdOfKey,
  type Session,
  type SessionKey,
  type SessionKind,
  sessionKindOfKey
} from '@server/services/stream-boot'
import { parseCacheDirName, rmDir, startSizeMonitor } from '@server/services/stream-storage'

export { sessionKindOfKey }

export type LeaseOwner = { userId: string | null; authSessionId: string | null }

export type Lease = {
  leaseId: string
  key: SessionKey
  userId: string | null
  authSessionId: string | null
  createdAt: number
  lastAccessAt: number
}

export type SessionHandle = {
  mode: StreamMode
  outputDir: string
  llHls: LlHlsMuxer | null
  mpegts: MpegtsHub | null
  touch: () => void
}

export type ExpiredVodLease = {
  recordingId: string
  /** Audio variant of the expired lease, restored exactly on revival. */
  audio: AudioSelection
  userId: string | null
  authSessionId: string | null
  expiredAt: number
  revivableUntil: number
}

const MAX_EXPIRED_VOD_LEASES = 500

export const byKey = new Map<SessionKey, Session>()
export const leases = new Map<string, Lease>()
/** Concurrent acquire coalescing per SessionKey (registered synchronously, before any await). */
export const pending = new Map<SessionKey, Promise<Session>>()
/** Keys of VOD boots that may spawn FFmpeg; completed-cache hits never enter this set. */
export const pendingTranscodeKeys = new Set<SessionKey>()
export const expiredVodLeases = new Map<string, ExpiredVodLease>()
export const pendingRevivals = new Map<string, Promise<SessionHandle | null>>()
/** leaseId -> recordingId of in-flight revivals (lease-drain accounting). */
export const revivalRecordingIds = new Map<string, string>()
/**
 * Legacy global revocation counter (read by stream-revival). It is NO LONGER bumped: a global counter let
 * an unrelated viewer's release fail other admissions. Revival relies on its `expiredVodLeases` entry being
 * purged by every scoped revocation; admissions use stream-admission's per-recording / per-owner fences.
 */
export const revocation = { gen: 0 }
/** Shutdown admission gate: closed by `shutdownAll()` (reopened only by the test reset). */
export const admission = { closed: false }
/** Kills of sessions that finished booting after the gate closed (awaited by `shutdownAll()`). */
const lateKills = new Set<Promise<void>>()
export const lateSessionKills = (): Promise<unknown> => Promise.allSettled([...lateKills])

export const stateLogger = logger.child({ module: 'stream-manager' })

// ---------------------------------------------------------------------------
// Activity / drain signalling (encode idle gate + per-recording lease drain)
// ---------------------------------------------------------------------------

let recordingIdleObserver: (recordingId: string) => void = () => {}

/** stream-lifecycle binds this to fire `onRecordingLeasesDrained` listeners. */
export function setRecordingIdleObserver(fn: (recordingId: string) => void): void {
  recordingIdleObserver = fn
}

/** Live / VOD / chase activity changed for `key`: wake the encode idle gate and lease-drain checks. */
export function signalActivity(key?: SessionKey): void {
  notifyEncodeActivityChanged()
  const recordingId = key ? recordingIdOfKey(key) : null
  if (recordingId === null) return
  queueMicrotask(() => {
    try {
      recordingIdleObserver(recordingId)
    } catch (err) {
      stateLogger.warn({ recordingId, err }, 'recording idle observer failed')
    }
  })
}

export function markPendingTranscode(key: SessionKey): void {
  pendingTranscodeKeys.add(key)
  signalActivity(key)
}

export function clearPendingTranscode(key: SessionKey): void {
  if (pendingTranscodeKeys.delete(key)) signalActivity(key)
}

const accessTimeoutFor = (kind: SessionKind): number =>
  kind === 'live' ? env.HLS_ACCESS_TIMEOUT_MS : env.VOD_ACCESS_TIMEOUT_MS

export function activeLiveSessionCount(): number {
  let count = 0
  for (const s of byKey.values()) if (s.kind === 'live') count++
  for (const k of pending.keys()) if (sessionKindOfKey(k) === 'live') count++
  return count
}

/** In-progress VOD + chase transcodes: running sessions plus boots about to spawn FFmpeg (deduped by key). */
export function activeVodTranscodeCount(): number {
  const keys = new Set(pendingTranscodeKeys)
  for (const s of byKey.values()) if (s.kind !== 'live' && !s.isVodComplete) keys.add(s.key)
  return keys.size
}

/** Exact `.hls-cache` dir names that must survive eviction: active VOD sessions and in-flight boots. */
export function protectedCacheDirNames(): Set<string> {
  const names = new Set<string>()
  for (const k of [...byKey.keys(), ...pending.keys()]) {
    if (sessionKindOfKey(k) !== 'recording') continue
    const name = cacheDirNameOfKey(k)
    if (name) names.add(name)
  }
  return names
}

export function teardownSession(session: Session, dropLeases: boolean): void {
  const removed = byKey.get(session.key) === session
  if (removed) byKey.delete(session.key)
  if (dropLeases) {
    for (const lid of session.leaseIds) leases.delete(lid)
    session.leaseIds.clear()
  }
  if (removed) signalActivity(session.key)
}

export async function killSession(session: Session, forceRemoveCache = false): Promise<void> {
  const { transcodeId, channelId, kind, outputDir, handle } = session
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }

  if (handle) {
    try {
      await handle.abort()
    } catch (err) {
      stateLogger.warn({ transcodeId, channelId, kind, err }, 'error during handle.abort()')
    }
  }

  // Chase output (`.hls-chase/<transcodeId>`) is never a reusable cache: always removed.
  const shouldRemoveDir = kind !== 'recording' || forceRemoveCache || !session.isVodComplete
  if (shouldRemoveDir) await rmDir(outputDir)
  teardownSession(session, true)
  stateLogger.info({ transcodeId, channelId, kind, removedDir: shouldRemoveDir }, 'session torn down')
}

export function issueLease(
  session: Session,
  owner?: LeaseOwner,
  leaseId: string = crypto.randomUUID()
): { sessionId: string; playlistUrl: string; mode: StreamMode } {
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
  const now = Date.now()
  leases.set(leaseId, {
    leaseId,
    key: session.key,
    userId: owner?.userId ?? null,
    authSessionId: owner?.authSessionId ?? null,
    createdAt: now,
    lastAccessAt: now
  })
  session.leaseIds.add(leaseId)
  session.lastAccessAt = now
  const playlistUrl =
    session.mode === 'mpegts' ? `/api/streams/${leaseId}/stream.ts` : `/api/streams/${leaseId}/playlist.m3u8`
  return { sessionId: leaseId, playlistUrl, mode: session.mode }
}

/** Arm the idle-kill timer (or drop a finished VOD from memory) once a session has no viewers. */
export function onSessionDrained(session: Session): void {
  if (session.leaseIds.size > 0) return
  // Completed VOD has no FFmpeg; drop in-memory tracking and keep the on-disk cache for instant replay.
  if (session.kind === 'recording' && session.isVodComplete) {
    teardownSession(session, false)
    return
  }
  // A naturally finished chase has nothing left to serve once its last viewer is gone.
  if (session.kind === 'chase' && session.isVodComplete) {
    void killSession(session)
    return
  }
  if (session.idleTimer !== null) return
  const idleMs = session.kind === 'live' ? env.HLS_IDLE_KILL_MS : env.VOD_IDLE_KILL_MS
  session.idleTimer = setTimeout(async () => {
    session.idleTimer = null
    if (session.leaseIds.size > 0) return
    stateLogger.info(
      { transcodeId: session.transcodeId, channelId: session.channelId, kind: session.kind },
      'idle timer fired — shutting down session'
    )
    await killSession(session)
  }, idleMs)
}

function stashExpiredVodLease(lease: Lease, now: number): void {
  for (const [id, entry] of expiredVodLeases) if (entry.revivableUntil <= now) expiredVodLeases.delete(id)
  const ttl = Math.min(env.VOD_REVIVAL_MAX_TTL_MS, 14_400_000, env.SESSION_TTL_DAYS * 86_400_000)
  expiredVodLeases.delete(lease.leaseId)
  const parsed = parseCacheDirName(cacheDirNameOfKey(lease.key) ?? '')
  expiredVodLeases.set(lease.leaseId, {
    recordingId: parsed.recordingId,
    audio: parsed.audio,
    userId: lease.userId,
    authSessionId: lease.authSessionId,
    expiredAt: now,
    revivableUntil: now + ttl
  })
  while (expiredVodLeases.size > MAX_EXPIRED_VOD_LEASES) {
    const oldest = expiredVodLeases.keys().next().value
    if (oldest === undefined) break
    expiredVodLeases.delete(oldest)
  }
}

export function purgeExpiredVodLeases(match: (entry: ExpiredVodLease) => boolean): void {
  for (const [id, entry] of expiredVodLeases) if (match(entry)) expiredVodLeases.delete(id)
}

/** Detach a lease. Only watchdog expiry (`stashVod`) leaves a revivable VOD record behind. */
export function detachLease(leaseId: string, stashVod = false): void {
  const lease = leases.get(leaseId)
  if (!lease) return
  leases.delete(leaseId)
  // Only completed-recording VOD leases are revivable; chase leases never are.
  if (stashVod && sessionKindOfKey(lease.key) === 'recording') stashExpiredVodLease(lease, Date.now())

  const session = byKey.get(lease.key)
  if (!session) {
    signalActivity(lease.key)
    return
  }
  session.leaseIds.delete(leaseId)
  stateLogger.debug(
    { leaseId, transcodeId: session.transcodeId, channelId: session.channelId, viewerCount: session.leaseIds.size },
    'viewer lease released'
  )
  onSessionDrained(session)
  signalActivity(lease.key)
}

export function getSessionHandle(leaseId: string): SessionHandle | null {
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
  return { mode: session.mode, outputDir: session.outputDir, llHls: session.llHls, mpegts: session.mpegts, touch }
}

// ---------------------------------------------------------------------------
// Access watchdog
// ---------------------------------------------------------------------------

let watchdogTimer: ReturnType<typeof setInterval> | null = null

export const isWatchdogRunning = (): boolean => watchdogTimer !== null

export function startWatchdog(): void {
  if (watchdogTimer !== null) return
  watchdogTimer = setInterval(() => {
    void watchdogScan()
  }, env.HLS_WATCHDOG_INTERVAL_MS)
  watchdogTimer.unref?.()
  startSizeMonitor()
}

export function stopWatchdog(): void {
  if (watchdogTimer === null) return
  clearInterval(watchdogTimer)
  watchdogTimer = null
}

export async function watchdogScan(): Promise<void> {
  if (byKey.size === 0) {
    stopWatchdog()
    return
  }
  const now = Date.now()

  // Expire stale per-viewer leases individually so one idle client does not inflate a shared session.
  for (const lease of [...leases.values()]) {
    const kind = sessionKindOfKey(lease.key)
    if (now - lease.lastAccessAt > accessTimeoutFor(kind)) {
      stateLogger.debug({ leaseId: lease.leaseId }, 'watchdog: expiring stale viewer lease')
      detachLease(lease.leaseId, kind === 'recording')
    }
  }

  for (const session of [...byKey.values()]) {
    const vod = session.kind !== 'live'
    if (session.handle?.hasExited()) {
      // A VOD whose FFmpeg exited cleanly is finalised by its exit handler (marker + isVodComplete).
      if (!(vod && (session.isVodComplete || session.handle.getExitCode() === 0))) {
        stateLogger.warn(
          { transcodeId: session.transcodeId, channelId: session.channelId, kind: session.kind },
          'watchdog: FFmpeg process already exited — cleaning up zombie session'
        )
        if (session.idleTimer !== null) clearTimeout(session.idleTimer)
        session.idleTimer = null
        await rmDir(session.outputDir)
        teardownSession(session, true)
        continue
      }
    }

    // A drained in-progress VOD is governed solely by its VOD_IDLE_KILL_MS timer.
    if (vod && session.leaseIds.size === 0 && session.idleTimer !== null) continue

    const idleMs = now - session.lastAccessAt
    if (idleMs <= accessTimeoutFor(session.kind)) continue

    stateLogger.warn(
      {
        transcodeId: session.transcodeId,
        channelId: session.channelId,
        kind: session.kind,
        viewerCount: session.leaseIds.size,
        idleSec: Math.round(idleMs / 1000)
      },
      'watchdog: no client access — releasing orphaned session'
    )
    if (session.kind === 'recording' && session.isVodComplete) {
      if (session.idleTimer !== null) clearTimeout(session.idleTimer)
      session.idleTimer = null
      teardownSession(session, false) // keeps .hls-cache/<cacheDirName>
    } else {
      await killSession(session)
    }
  }
}

/** Boot hooks handed to stream-boot so it can publish sessions into this index. */
export const bootHooks: BootHooks = {
  register(session) {
    if (admission.closed) {
      // Finished booting during shutdown: never publish it; tear the transcode down immediately.
      const kill: Promise<void> = killSession(session).finally(() => lateKills.delete(kill))
      lateKills.add(kill)
      return
    }
    byKey.set(session.key, session)
    startWatchdog()
    signalActivity(session.key)
  },
  isCurrent: (session) => byKey.get(session.key) === session,
  teardown: (session, dropLeases) => teardownSession(session, dropLeases),
  changed: (session) => signalActivity(session.key)
}

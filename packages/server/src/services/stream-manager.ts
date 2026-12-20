// Stream manager public API: live/VOD acquisition with single-flight coalescing, lease
// release/revocation and revocation-safe revival of expired VOD leases.
// State and watchdog live in stream-state.ts, FFmpeg boot in stream-boot.ts, disk in stream-storage.ts.

import path from 'node:path'
import { env } from '@server/lib/config'
import { type Codec, QUALITY_PRESETS, type Quality } from '@server/lib/ffmpeg'
import type { StreamInfo, StreamMode } from '@server/schemas/stream.dto'
import { assertValidChannelId } from '@server/services/mirakc-client'
import {
  bootLiveSession,
  liveSessionKey,
  openCachedVodSession,
  recordingSessionKey,
  type Session,
  type SessionKey,
  startVodTranscodeSession
} from '@server/services/stream-boot'
import {
  _resetRevivalDepsForTests,
  _setRevivalDepsForTests,
  isRevivalAuthValid,
  lookupRevivalPath
} from '@server/services/stream-revival'
import {
  activeLiveSessionCount,
  activeVodTranscodeCount,
  bootHooks,
  byKey,
  detachLease,
  expiredVodLeases,
  getSessionHandle,
  issueLease,
  isWatchdogRunning,
  killSession,
  type LeaseOwner,
  leases,
  onSessionDrained,
  pending,
  pendingRevivals,
  pendingTranscodeKeys,
  protectedRecordingIds,
  purgeExpiredVodLeases,
  revocation,
  type SessionHandle,
  startWatchdog,
  stateLogger,
  stopWatchdog,
  watchdogScan
} from '@server/services/stream-state'
import {
  cleanOrphanSessions as cleanOrphanDirs,
  evictVodCacheIfNeeded,
  isVodCacheComplete,
  rmDir,
  stopSizeMonitor,
  vodCacheDirFor
} from '@server/services/stream-storage'

export type { LeaseOwner, SessionHandle }

// ---------------------------------------------------------------------------
// VOD acquisition
// ---------------------------------------------------------------------------

async function bootVodSession(recordingId: string, filePath: string, key: SessionKey): Promise<Session> {
  // Completed disk-cache hits never consume a transcode slot.
  if (await isVodCacheComplete(recordingId)) return openCachedVodSession(recordingId, bootHooks)
  if (activeVodTranscodeCount() >= env.MAX_VOD_SESSIONS) throw new Error('max_vod_sessions_reached')
  pendingTranscodeKeys.add(key)
  try {
    await evictVodCacheIfNeeded((id) => protectedRecordingIds().has(id))
    return await startVodTranscodeSession(recordingId, filePath, bootHooks)
  } finally {
    pendingTranscodeKeys.delete(key)
  }
}

/** Join or boot the VOD session. `pending` is set synchronously, before the first await in the boot. */
async function acquireRecordingSession(recordingId: string, filePath: string): Promise<Session> {
  const key = recordingSessionKey(recordingId)
  const existing = byKey.get(key)
  if (existing) return existing
  const inFlight = pending.get(key)
  if (inFlight) return inFlight

  const bootPromise = bootVodSession(recordingId, filePath, key)
  pending.set(key, bootPromise)
  try {
    return await bootPromise
  } finally {
    if (pending.get(key) === bootPromise) pending.delete(key)
  }
}

/** Acquire the VOD session and lease it, retrying once if it was torn down in between (unless revoked). */
async function leaseRecordingSession(recordingId: string, filePath: string, owner?: LeaseOwner) {
  const gen = revocation.gen
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await acquireRecordingSession(recordingId, filePath)
    if (revocation.gen !== gen) break
    if (byKey.get(session.key) === session) return issueLease(session, owner)
  }
  throw new Error('recording_invalidated')
}

// ---------------------------------------------------------------------------
// Revival of expired VOD leases
// ---------------------------------------------------------------------------

async function reviveLease(leaseId: string): Promise<SessionHandle | null> {
  const gen = revocation.gen
  const entry = expiredVodLeases.get(leaseId)
  if (!entry || Date.now() > entry.revivableUntil) {
    expiredVodLeases.delete(leaseId)
    return null
  }
  const revoked = () => revocation.gen !== gen || !expiredVodLeases.has(leaseId)

  if (!(await isRevivalAuthValid(entry))) {
    expiredVodLeases.delete(leaseId)
    return null
  }
  const safePath = await lookupRevivalPath(entry.recordingId)
  if (!safePath) {
    expiredVodLeases.delete(leaseId)
    return null
  }
  if (revoked()) return null

  let session: Session
  try {
    session = await acquireRecordingSession(entry.recordingId, safePath)
  } catch (err) {
    stateLogger.warn({ leaseId, recordingId: entry.recordingId, err }, 'VOD lease revival failed')
    return null
  }
  if (revoked() || Date.now() > entry.revivableUntil || byKey.get(session.key) !== session) {
    if (Date.now() > entry.revivableUntil) expiredVodLeases.delete(leaseId)
    onSessionDrained(session)
    return null
  }

  // Bind synchronously after the final revocation check so nothing can interleave.
  issueLease(session, { userId: entry.userId, authSessionId: entry.authSessionId }, leaseId)
  expiredVodLeases.delete(leaseId)
  startWatchdog()
  stateLogger.info({ leaseId, recordingId: entry.recordingId }, 'revived expired VOD lease')
  return getSessionHandle(leaseId)
}

function resolveOrReviveSessionHandle(leaseId: string): Promise<SessionHandle | null> {
  const active = getSessionHandle(leaseId)
  if (active) return Promise.resolve(active)
  const inFlight = pendingRevivals.get(leaseId)
  if (inFlight) return inFlight
  const revival = reviveLease(leaseId).finally(() => {
    pendingRevivals.delete(leaseId)
  })
  pendingRevivals.set(leaseId, revival)
  return revival
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const streamManager = {
  cleanOrphanSessions: () => cleanOrphanDirs(new Set([...byKey.values()].map((s) => path.basename(s.outputDir)))),

  /** Acquire (or join) a live transcode session and issue a unique per-viewer leaseId. */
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
    if (existing) return issueLease(existing, owner)

    const inFlight = pending.get(key)
    if (inFlight) return issueLease(await inFlight, owner)

    if (activeLiveSessionCount() >= env.MAX_LIVE_SESSIONS) throw new Error('max_live_sessions_reached')

    const bootPromise = bootLiveSession(safeChannelId, codec, quality, mode, bootHooks)
    pending.set(key, bootPromise)
    let session: Session
    try {
      session = await bootPromise
    } finally {
      pending.delete(key)
    }
    return issueLease(session, owner)
  },

  /** Acquire (or join) a VOD HLS session backed by the persistent cache under RECORDINGS_DIR/.hls-cache. */
  async acquireRecording(
    recordingId: string,
    filePath: string,
    owner?: LeaseOwner
  ): Promise<{ sessionId: string; playlistUrl: string }> {
    return leaseRecordingSession(recordingId, filePath, owner)
  },

  /** Release a lease (also forgets any revivable record). 'forbidden' if the requester does not own it. */
  release(leaseId: string, requester?: { userId: string; role: string }): 'ok' | 'forbidden' {
    const ownerId = leases.get(leaseId)?.userId ?? expiredVodLeases.get(leaseId)?.userId ?? null
    if (ownerId !== null && requester && requester.role !== 'admin' && ownerId !== requester.userId) {
      return 'forbidden'
    }
    revocation.gen++
    expiredVodLeases.delete(leaseId)
    detachLease(leaseId)
    return 'ok'
  },

  /** Immediately revoke all stream leases owned by a user (on disable/delete/password reset). */
  revokeUserLeases(userId: string): void {
    revocation.gen++
    purgeExpiredVodLeases((e) => e.userId === userId)
    for (const lease of [...leases.values()]) if (lease.userId === userId) detachLease(lease.leaseId)
  },

  /** Immediately revoke all stream leases tied to an auth session (on logout/revoke). */
  revokeAuthSessionLeases(authSessionId: string): void {
    revocation.gen++
    purgeExpiredVodLeases((e) => e.authSessionId === authSessionId)
    for (const lease of [...leases.values()]) if (lease.authSessionId === authSessionId) detachLease(lease.leaseId)
  },

  /** Tear down every trace of a recording's VOD playback (deleted recording): sessions, leases, cache dir. */
  async invalidateRecordingCache(recordingId: string): Promise<void> {
    revocation.gen++
    purgeExpiredVodLeases((e) => e.recordingId === recordingId)
    const key = recordingSessionKey(recordingId)
    const inFlight = pending.get(key)
    if (inFlight) await inFlight.catch(() => {})
    const active = byKey.get(key)
    if (active) await killSession(active, true)
    for (const lease of [...leases.values()]) if (lease.key === key) leases.delete(lease.leaseId)
    purgeExpiredVodLeases((e) => e.recordingId === recordingId)
    revocation.gen++
    await rmDir(vodCacheDirFor(recordingId))
  },

  getStreamInfo(leaseId: string): StreamInfo | null {
    const lease = leases.get(leaseId)
    const session = lease ? byKey.get(lease.key) : undefined
    if (!session) return null

    const stats = session.handle?.getStats()
    const preset = QUALITY_PRESETS[session.quality]
    return {
      codec: session.codec,
      resolution: session.resolution,
      bitrate: stats && stats.bitrateKbps > 0 ? stats.bitrateKbps : preset.bitrate,
      fps: stats && stats.fps > 0 ? stats.fps : preset.fps,
      hwAccel: env.HW_ACCEL_TYPE,
      viewerCount: session.leaseIds.size,
      droppedFrames: stats?.droppedFrames ?? 0,
      bufferSec: 0
    }
  },

  async shutdownAll(): Promise<void> {
    const sessions = [...byKey.values()]
    stateLogger.info({ count: sessions.length }, 'shutting down all sessions')
    stopWatchdog()
    stopSizeMonitor()
    await Promise.all(sessions.map((session) => killSession(session)))
    leases.clear()
    expiredVodLeases.clear()
  },

  getSessionDir(leaseId: string): string | null {
    return getSessionHandle(leaseId)?.outputDir ?? null
  },

  getSessionHandle,
  resolveOrReviveSessionHandle
}

// ---------------------------------------------------------------------------
// Test seams
// ---------------------------------------------------------------------------

export { _setRevivalDepsForTests as _setStreamDepsForTests, watchdogScan as _watchdogScanForTests }

export function _streamStateForTests() {
  return {
    sessions: byKey.size,
    leases: leases.size,
    pending: pending.size,
    expiredVodLeases: expiredVodLeases.size,
    revocationGen: revocation.gen,
    watchdogRunning: isWatchdogRunning(),
    vodTranscodes: activeVodTranscodeCount()
  }
}

export function _expiredVodLeaseForTests(leaseId: string) {
  return expiredVodLeases.get(leaseId) ?? null
}

export async function _resetStreamManagerForTests(): Promise<void> {
  await streamManager.shutdownAll()
  byKey.clear()
  leases.clear()
  pending.clear()
  pendingTranscodeKeys.clear()
  expiredVodLeases.clear()
  pendingRevivals.clear()
  _resetRevivalDepsForTests()
}

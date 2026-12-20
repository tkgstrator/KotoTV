// Stream manager public API: live/VOD/chase acquisition with single-flight coalescing, lease
// release/revocation, revocation-safe revival of expired VOD leases and barrier-guarded invalidation.
// State and watchdog live in stream-state.ts, FFmpeg boot in stream-boot.ts, chase in stream-chase.ts,
// per-recording barrier in stream-lifecycle.ts, scoped admission fences in stream-admission.ts, disk in
// stream-storage.ts.

import path from 'node:path'
import { env } from '@server/lib/config'
import { type Codec, QUALITY_PRESETS, type Quality } from '@server/lib/ffmpeg'
import { DEFAULT_AUDIO_SELECTION } from '@server/lib/ffmpeg-audio'
import type { StreamInfo, StreamMode } from '@server/schemas/stream.dto'
import { invalidateProbeCache } from '@server/services/media-probe'
import { assertValidChannelId } from '@server/services/mirakc-client'
import type { AudioSelection } from '@server/services/recording-types'
import {
  type AdmissionCheck,
  admissionGuard,
  assertAdmission,
  bumpOwnerGeneration,
  bumpRecordingGeneration,
  recordingGeneration,
  retireIfUnleased,
  shutdownAllSessions
} from '@server/services/stream-admission'
import {
  bootLiveSession,
  liveSessionKey,
  openCachedVodSession,
  recordingIdOfKey,
  recordingSessionKey,
  type Session,
  type SessionKey,
  startVodTranscodeSession
} from '@server/services/stream-boot'
import { acquireChaseSession, type ChaseOptions, killAllChaseSessions } from '@server/services/stream-chase'
import { registerStreamHooks } from '@server/services/stream-hooks'
import {
  _resetStreamLifecycleForTests,
  hasActiveRecordingLeases,
  invalidateIfIdleUnderBarrier,
  onRecordingLeasesDrained,
  waitForRecordingBarrier,
  withRecordingBarrier
} from '@server/services/stream-lifecycle'
import {
  _resetRevivalDepsForTests,
  _setRevivalDepsForTests,
  resolveOrReviveSessionHandle as resolveOrRevive
} from '@server/services/stream-revival'
import {
  activeLiveSessionCount,
  activeVodTranscodeCount,
  admission,
  bootHooks,
  byKey,
  clearPendingTranscode,
  detachLease,
  expiredVodLeases,
  getSessionHandle,
  issueLease,
  isWatchdogRunning,
  killSession,
  type LeaseOwner,
  leases,
  markPendingTranscode,
  pending,
  pendingRevivals,
  pendingTranscodeKeys,
  protectedCacheDirNames,
  purgeExpiredVodLeases,
  revivalRecordingIds,
  type SessionHandle,
  signalActivity,
  watchdogScan
} from '@server/services/stream-state'
import {
  cleanOrphanSessions as cleanOrphanDirs,
  computeVodFingerprint,
  evictVodCacheIfNeeded,
  isVodCacheComplete,
  removeAllVodCacheVariants,
  setChaseLowDiskHandler,
  vodCacheDirName
} from '@server/services/stream-storage'

export type { LeaseOwner, SessionHandle }

/** VOD / chase audio options resolved by the route (probe-validated) + its captured `expectedGen`. */
export type RecordingAudioOptions = ChaseOptions
type LeaseResult = { sessionId: string; playlistUrl: string; mode: StreamMode }

/** Bound on waiting for in-flight boots during shutdown; later finishers are killed on registration. */
const SHUTDOWN_DRAIN_MS = 5_000

// ---------------------------------------------------------------------------
// VOD acquisition
// ---------------------------------------------------------------------------

async function bootVodSession(
  recordingId: string,
  filePath: string,
  key: SessionKey,
  opts: RecordingAudioOptions,
  bootGen: number
): Promise<Session> {
  // The source is only trusted while the recording's generation is unchanged (encode swap / delete).
  const assertSource = () => {
    if (recordingGeneration(recordingId) !== bootGen) throw new Error('recording_invalidated')
  }
  const audio = opts.audio ?? DEFAULT_AUDIO_SELECTION
  const dirName = vodCacheDirName(recordingId, audio)
  const fingerprint = await computeVodFingerprint(filePath)
  const cacheHit = await isVodCacheComplete(dirName, fingerprint)
  assertSource()
  // Completed disk-cache hits (matching the current source) never consume a transcode slot.
  if (cacheHit) return openCachedVodSession(recordingId, bootHooks, audio)
  if (activeVodTranscodeCount() >= env.MAX_VOD_SESSIONS) throw new Error('max_vod_sessions_reached')
  markPendingTranscode(key)
  try {
    await evictVodCacheIfNeeded((name) => protectedCacheDirNames().has(name))
    assertSource() // last check before FFmpeg is spawned
    return await startVodTranscodeSession(recordingId, filePath, bootHooks, {
      audio,
      enableAacDualMono: opts.enableAacDualMono ?? false,
      fingerprint
    })
  } finally {
    clearPendingTranscode(key)
  }
}

/** Join or boot the VOD session. `pending` is set synchronously after the (non-yielding) barrier check. */
async function acquireRecordingSession(
  recordingId: string,
  filePath: string,
  opts: RecordingAudioOptions,
  check: AdmissionCheck
): Promise<Session> {
  const key = recordingSessionKey(recordingId, opts.audio)
  const wait = waitForRecordingBarrier(recordingId)
  if (wait) await wait
  assertAdmission(check)
  const existing = byKey.get(key)
  if (existing) return existing
  const inFlight = pending.get(key)
  if (inFlight) return inFlight

  const bootPromise = bootVodSession(recordingId, filePath, key, opts, recordingGeneration(recordingId))
  pending.set(key, bootPromise)
  try {
    return await bootPromise
  } finally {
    if (pending.get(key) === bootPromise) pending.delete(key)
  }
}

/** Acquire the VOD session and lease it, retrying once if it was torn down in between (unless revoked). */
async function leaseRecordingSession(
  recordingId: string,
  filePath: string,
  owner: LeaseOwner | undefined,
  opts: RecordingAudioOptions
): Promise<LeaseResult> {
  // Scoped fence: only invalidating THIS recording or revoking THIS owner fails the admission.
  const check = admissionGuard(recordingId, owner, opts.expectedGen)
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await acquireRecordingSession(recordingId, filePath, opts, check)
    const failure = check()
    if (failure) {
      retireIfUnleased(session)
      throw new Error(failure)
    }
    if (byKey.get(session.key) === session) return issueLease(session, owner)
  }
  throw new Error('recording_invalidated')
}

// ---------------------------------------------------------------------------
// Invalidation (deleted / re-encoded recordings)
// ---------------------------------------------------------------------------

/** Kill every VOD + chase session of the recording (all variants) and remove all cache variants. */
async function invalidateUnlocked(recordingId: string): Promise<void> {
  bumpRecordingGeneration(recordingId)
  purgeExpiredVodLeases((e) => e.recordingId === recordingId)
  const owns = (key: string) => recordingIdOfKey(key) === recordingId
  await Promise.all([...pending.entries()].filter(([k]) => owns(k)).map(([, p]) => p.catch(() => {})))
  await Promise.all([...byKey.values()].filter((s) => owns(s.key)).map((s) => killSession(s, true)))
  for (const lease of [...leases.values()]) if (owns(lease.key)) leases.delete(lease.leaseId)
  purgeExpiredVodLeases((e) => e.recordingId === recordingId)
  bumpRecordingGeneration(recordingId)
  await removeAllVodCacheVariants(recordingId)
  invalidateProbeCache(recordingId)
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const streamManager = {
  cleanOrphanSessions: () => cleanOrphanDirs(new Set([...byKey.values()].map((s) => path.basename(s.outputDir)))),

  /** Recording invalidation generation; routes capture it BEFORE DB lookup and pass it as `expectedGen`. */
  recordingGeneration,

  /** Acquire (or join) a live transcode session and issue a unique per-viewer leaseId. */
  async acquireLive(
    channelId: string,
    codec: Codec,
    quality: Quality,
    owner?: LeaseOwner,
    mode: StreamMode = 'hls',
    audio: AudioSelection = DEFAULT_AUDIO_SELECTION
  ): Promise<LeaseResult> {
    const safeChannelId = assertValidChannelId(channelId)
    const key = liveSessionKey(safeChannelId, codec, quality, mode, audio)
    if (admission.closed) throw new Error('stream_manager_shutting_down')

    const existing = byKey.get(key)
    if (existing) return issueLease(existing, owner)

    const inFlight = pending.get(key)
    if (inFlight) return issueLease(await inFlight, owner)

    if (activeLiveSessionCount() >= env.MAX_LIVE_SESSIONS) throw new Error('max_live_sessions_reached')

    const bootPromise = bootLiveSession(safeChannelId, codec, quality, mode, bootHooks, audio)
    pending.set(key, bootPromise)
    signalActivity(key) // live start preempts idle encode jobs immediately
    let session: Session
    try {
      session = await bootPromise
    } finally {
      pending.delete(key)
      signalActivity(key)
    }
    // Booted after shutdown began: the registration guard already tore it down.
    if (admission.closed || byKey.get(key) !== session) throw new Error('stream_manager_shutting_down')
    return issueLease(session, owner)
  },

  /** Acquire (or join) a VOD HLS session backed by the persistent cache under RECORDINGS_DIR/.hls-cache. */
  acquireRecording(
    recordingId: string,
    filePath: string,
    owner?: LeaseOwner,
    opts: RecordingAudioOptions = {}
  ): Promise<LeaseResult> {
    return leaseRecordingSession(recordingId, filePath, owner, opts)
  },

  /** Acquire (or join) chase playback of an in-progress recording's growing `.tmp.ts`. */
  acquireChase(
    recordingId: string,
    tmpPath: string,
    owner?: LeaseOwner,
    opts: RecordingAudioOptions = {}
  ): Promise<LeaseResult> {
    return acquireChaseSession(recordingId, tmpPath, owner, opts)
  },

  /** Release a lease (also forgets any revivable record). 'forbidden' if the requester does not own it. */
  release(leaseId: string, requester?: { userId: string; role: string }): 'ok' | 'forbidden' {
    const ownerId = leases.get(leaseId)?.userId ?? expiredVodLeases.get(leaseId)?.userId ?? null
    if (ownerId !== null && requester && requester.role !== 'admin' && ownerId !== requester.userId) {
      return 'forbidden'
    }
    // Lease-scoped: never bumps any generation (other viewers' in-flight admissions are unaffected).
    expiredVodLeases.delete(leaseId)
    detachLease(leaseId)
    return 'ok'
  },

  /** Immediately revoke all stream leases owned by a user (on disable/delete/password reset). */
  revokeUserLeases(userId: string): void {
    bumpOwnerGeneration('user', userId)
    purgeExpiredVodLeases((e) => e.userId === userId)
    for (const lease of [...leases.values()]) if (lease.userId === userId) detachLease(lease.leaseId)
  },

  /** Immediately revoke all stream leases tied to an auth session (on logout/revoke). */
  revokeAuthSessionLeases(authSessionId: string): void {
    bumpOwnerGeneration('auth', authSessionId)
    purgeExpiredVodLeases((e) => e.authSessionId === authSessionId)
    for (const lease of [...leases.values()]) if (lease.authSessionId === authSessionId) detachLease(lease.leaseId)
  },

  /** Tear down every trace of a recording's VOD/chase playback (all variants) under the barrier. */
  invalidateRecordingCache(recordingId: string): Promise<void> {
    return withRecordingBarrier(recordingId, () => invalidateUnlocked(recordingId))
  },

  /** Under the barrier: when idle, invalidate caches and run `onIdle`; resolves whether it ran. */
  invalidateRecordingCacheIfIdle(recordingId: string, onIdle: () => Promise<void>): Promise<boolean> {
    return invalidateIfIdleUnderBarrier(recordingId, () => invalidateUnlocked(recordingId), onIdle)
  },

  hasActiveRecordingLeases,
  onRecordingLeasesDrained,
  killAllChaseSessions,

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

  /** Close admission, drain in-flight boots / revivals (bounded), then kill every session (incl. late boots). */
  shutdownAll: (): Promise<void> => shutdownAllSessions(SHUTDOWN_DRAIN_MS),

  getSessionDir(leaseId: string): string | null {
    return getSessionHandle(leaseId)?.outputDir ?? null
  },

  getSessionHandle,
  resolveOrReviveSessionHandle: (leaseId: string): Promise<SessionHandle | null> => {
    if (admission.closed) return Promise.resolve(getSessionHandle(leaseId))
    return resolveOrRevive(leaseId, (recordingId, filePath, opts, isRevoked) => {
      const recordingCheck = admissionGuard(recordingId)
      return acquireRecordingSession(recordingId, filePath, opts, () =>
        isRevoked() ? 'lease_revoked' : recordingCheck()
      )
    })
  }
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
    watchdogRunning: isWatchdogRunning(),
    vodTranscodes: activeVodTranscodeCount()
  }
}

export function _expiredVodLeaseForTests(leaseId: string) {
  return expiredVodLeases.get(leaseId) ?? null
}

export async function _resetStreamManagerForTests(): Promise<void> {
  await streamManager.shutdownAll()
  admission.closed = false
  byKey.clear()
  leases.clear()
  pending.clear()
  pendingTranscodeKeys.clear()
  expiredVodLeases.clear()
  pendingRevivals.clear()
  revivalRecordingIds.clear()
  _resetRevivalDepsForTests()
  _resetStreamLifecycleForTests()
}

// ---------------------------------------------------------------------------
// Late-bound hooks (encode queue / deletion never import this module directly)
// ---------------------------------------------------------------------------

registerStreamHooks({
  hasActiveRecordingLeases,
  activeLiveCount: activeLiveSessionCount,
  activeVodTranscodeCount,
  onRecordingLeasesDrained,
  invalidateRecordingCache: (recordingId) => streamManager.invalidateRecordingCache(recordingId),
  invalidateRecordingCacheIfIdle: (recordingId, onIdle) =>
    streamManager.invalidateRecordingCacheIfIdle(recordingId, onIdle)
})
setChaseLowDiskHandler(async () => {
  await killAllChaseSessions()
})

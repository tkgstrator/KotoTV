// Revival of expired VOD leases. Live revalidation checks run immediately before a lease is revived:
// the owning auth session/user must still be valid and the Recording row must still be playable.
// The VOD acquirer is injected by stream-manager (no import cycle).

import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resolveSafeRecordingPath } from '@server/lib/recording-files'
import { isAuthEnforced } from '@server/services/auth-service'
import { type AuthStore, getAuthStore } from '@server/services/auth-store'
import { probeRecordingAudioTracks, shouldEnableAacDualMono } from '@server/services/media-probe'
import type { AudioSelection } from '@server/services/recording-types'
import { recordingSessionKey, type Session } from '@server/services/stream-boot'
import {
  byKey,
  type ExpiredVodLease,
  expiredVodLeases,
  getSessionHandle,
  issueLease,
  onSessionDrained,
  pendingRevivals,
  revivalRecordingIds,
  type SessionHandle,
  signalActivity,
  startWatchdog,
  stateLogger
} from '@server/services/stream-state'

export type StreamAuthValidator = Pick<AuthStore, 'findSessionById' | 'findUserById'> & {
  /** Whether authentication is currently enforced (defaults to auth-service `isAuthEnforced`). */
  isEnforced?: () => Promise<boolean>
}
export type StreamRecordingLookup = (recordingId: string) => Promise<{ status: string; filePath: string | null } | null>

const defaultRecordingLookup: StreamRecordingLookup = (id) =>
  prisma.recording.findUnique({ where: { id }, select: { status: true, filePath: true } })

let authValidatorOverride: StreamAuthValidator | null = null
let recordingLookup: StreamRecordingLookup = defaultRecordingLookup

/** Test seam: inject auth / recording lookups. `authValidator: null` restores the real auth store. */
export function _setRevivalDepsForTests(deps: {
  authValidator?: StreamAuthValidator | null
  recordingLookup?: StreamRecordingLookup
}): void {
  if (deps.authValidator !== undefined) authValidatorOverride = deps.authValidator
  if (deps.recordingLookup) recordingLookup = deps.recordingLookup
}

export function _resetRevivalDepsForTests(): void {
  authValidatorOverride = null
  recordingLookup = defaultRecordingLookup
}

async function authEnforced(): Promise<boolean> {
  const check = authValidatorOverride?.isEnforced
  return check ? check() : (await isAuthEnforced()).authEnabled
}

/** The lease's auth session must exist, be unrevoked and unexpired, and its user active (when auth is on). */
export async function isRevivalAuthValid(entry: ExpiredVodLease): Promise<boolean> {
  if (env.AUTH_MODE === 'disabled') return true
  if (!entry.authSessionId || !entry.userId) return !(await authEnforced())
  const store = authValidatorOverride ?? getAuthStore()
  const [authSession, user] = await Promise.all([
    store.findSessionById(entry.authSessionId),
    store.findUserById(entry.userId)
  ])
  return (
    authSession !== null &&
    authSession.userId === entry.userId &&
    authSession.revokedAt === null &&
    authSession.expiresAt.getTime() > Date.now() &&
    user !== null &&
    !user.disabled
  )
}

/** Re-query the Recording row; returns a freshly validated real path only for a completed recording. */
export async function lookupRevivalPath(recordingId: string): Promise<string | null> {
  const rec = await recordingLookup(recordingId)
  if (rec?.status !== 'completed' || !rec.filePath) return null
  return resolveSafeRecordingPath(rec.filePath)
}

/**
 * Exact audio variant of an expired lease. `-dual_mono_mode` is only re-enabled when the (cached)
 * probe says the selected track is AAC or the probe is unavailable.
 */
export async function revivalAudioOptions(
  entry: Pick<ExpiredVodLease, 'recordingId' | 'audio'>,
  safePath: string
): Promise<{ audio: AudioSelection; enableAacDualMono: boolean }> {
  const audio = entry.audio
  if (audio.dualMonoMode === 'both') return { audio, enableAacDualMono: false }
  const tracks = await probeRecordingAudioTracks(entry.recordingId, safePath, false)
  return { audio, enableAacDualMono: shouldEnableAacDualMono(tracks, audio.audioTrackIndex) }
}

export type RevivalAcquire = (
  recordingId: string,
  filePath: string,
  opts: { audio: AudioSelection; enableAacDualMono: boolean },
  isRevoked: () => boolean
) => Promise<Session>

async function reviveLease(leaseId: string, acquire: RevivalAcquire): Promise<SessionHandle | null> {
  const entry = expiredVodLeases.get(leaseId)
  if (!entry || Date.now() > entry.revivableUntil) {
    expiredVodLeases.delete(leaseId)
    return null
  }
  const revoked = () => !expiredVodLeases.has(leaseId)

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
    const audioOpts = await revivalAudioOptions(entry, safePath)
    if (revoked()) return null
    session = await acquire(entry.recordingId, safePath, audioOpts, revoked)
  } catch (err) {
    if (revoked()) return null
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

/** Active handle, or a single-flight revival of an expired VOD lease (exact audio variant). */
export function resolveOrReviveSessionHandle(leaseId: string, acquire: RevivalAcquire): Promise<SessionHandle | null> {
  const active = getSessionHandle(leaseId)
  if (active) return Promise.resolve(active)
  const inFlight = pendingRevivals.get(leaseId)
  if (inFlight) return inFlight
  const recordingId = expiredVodLeases.get(leaseId)?.recordingId
  if (recordingId) revivalRecordingIds.set(leaseId, recordingId)
  const revival = reviveLease(leaseId, acquire).finally(() => {
    pendingRevivals.delete(leaseId)
    revivalRecordingIds.delete(leaseId)
    if (recordingId) signalActivity(recordingSessionKey(recordingId))
  })
  pendingRevivals.set(leaseId, revival)
  return revival
}

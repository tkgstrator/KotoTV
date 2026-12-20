// Admission fencing for stream sessions (VOD / chase / revival boots):
// - per-recording invalidation generations, bumped only by invalidating THAT recording;
// - owner-scoped (user / auth session) revocation generations;
// - the shutdown drain of in-flight boots and revivals.
// An admission snapshots these synchronously before its first await and fails only when ITS recording
// was invalidated or ITS owner was revoked: an unrelated viewer releasing or revoking a lease on another
// recording never fails it.

import type { Session } from '@server/services/stream-boot'
import {
  admission,
  byKey,
  expiredVodLeases,
  killSession,
  type LeaseOwner,
  lateSessionKills,
  leases,
  pending,
  pendingRevivals,
  stateLogger,
  stopWatchdog
} from '@server/services/stream-state'
import { stopSizeMonitor } from '@server/services/stream-storage'

export type AdmissionFailure = 'recording_invalidated' | 'lease_revoked'
export type AdmissionCheck = () => AdmissionFailure | null

const recordingGens = new Map<string, number>()
const ownerGens = new Map<string, number>()

/** Current invalidation generation of `recordingId` (0 until it is first invalidated). */
export const recordingGeneration = (recordingId: string): number => recordingGens.get(recordingId) ?? 0

export function bumpRecordingGeneration(recordingId: string): void {
  recordingGens.set(recordingId, recordingGeneration(recordingId) + 1)
}

export function bumpOwnerGeneration(kind: 'user' | 'auth', id: string): void {
  const key = `${kind}:${id}`
  ownerGens.set(key, (ownerGens.get(key) ?? 0) + 1)
}

function ownerKeys(owner: LeaseOwner | undefined): string[] {
  const keys: string[] = []
  if (owner?.userId) keys.push(`user:${owner.userId}`)
  if (owner?.authSessionId) keys.push(`auth:${owner.authSessionId}`)
  return keys
}

/**
 * Snapshot for one admission. `expectedGen` is the recording generation the caller captured BEFORE its
 * DB lookup / path resolution / probing (defaults to the current one).
 */
export function admissionGuard(recordingId: string, owner?: LeaseOwner, expectedGen?: number): AdmissionCheck {
  const recGen = expectedGen ?? recordingGeneration(recordingId)
  const keys = ownerKeys(owner)
  const base = keys.map((k) => ownerGens.get(k) ?? 0)
  return () => {
    if (recordingGeneration(recordingId) !== recGen) return 'recording_invalidated'
    if (admission.closed || keys.some((k, i) => (ownerGens.get(k) ?? 0) !== base[i])) return 'lease_revoked'
    return null
  }
}

/** Throw the admission failure, if any. */
export function assertAdmission(check: AdmissionCheck): void {
  const failure = check()
  if (failure) throw new Error(failure)
}

/**
 * A boot whose admission went stale must not leave a zero-viewer transcode behind. Deferred one macrotask
 * so admissions coalesced onto the same boot (resumed in the same microtask burst) can lease it first.
 */
export function retireIfUnleased(session: Session): void {
  const timer = setTimeout(() => {
    if (session.leaseIds.size === 0 && byKey.get(session.key) === session) void killSession(session)
  }, 0)
  timer.unref?.()
}

/** Wait (bounded) for every in-flight boot and revival to settle. The admission gate must be closed. */
export async function drainInFlightBoots(timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const bounded = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve()
    }, timeoutMs)
  })
  const drain = (async () => {
    while (!timedOut && (pending.size > 0 || pendingRevivals.size > 0)) {
      await Promise.allSettled([...pending.values(), ...pendingRevivals.values()])
      await new Promise((resolve) => setImmediate(resolve)) // let `finally` cleanups run; never spin
    }
  })()
  await Promise.race([drain, bounded])
  clearTimeout(timer)
}

/**
 * Close admission (new boots / revivals are rejected immediately), drain in-flight boots and revivals
 * (bounded; later finishers are killed by the registration guard), then kill every session, including
 * those that finished booting during the drain. Idempotent.
 */
export async function shutdownAllSessions(drainMs: number): Promise<void> {
  admission.closed = true
  stopWatchdog()
  stopSizeMonitor()
  await drainInFlightBoots(drainMs)
  const sessions = [...byKey.values()]
  stateLogger.info({ count: sessions.length }, 'shutting down all sessions')
  await Promise.all(sessions.map((session) => killSession(session)))
  await lateSessionKills()
  leases.clear()
  expiredVodLeases.clear()
}

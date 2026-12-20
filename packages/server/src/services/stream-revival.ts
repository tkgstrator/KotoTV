// Live revalidation checks run immediately before an expired VOD lease is revived:
// the owning auth session/user must still be valid and the Recording row must still be playable.

import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { resolveSafeRecordingPath } from '@server/lib/recording-files'
import { isAuthEnforced } from '@server/services/auth-service'
import { type AuthStore, getAuthStore } from '@server/services/auth-store'
import type { ExpiredVodLease } from '@server/services/stream-state'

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

// Transactions behind email OTP sign-in. Each one locks the user row before touching that user's
// challenges, limits or sessions. updateUserAtomic takes the same lock first, so an account change and
// a sign-in never interleave.

import type { EmailOtpLimit, Prisma } from '@server/generated/prisma/client'
import { prisma } from '@server/lib/prisma'
import type { UserRecord, UserSessionRecord } from '@server/services/auth-store'

export const RESEND_COOLDOWN_SEC = 60
export const MAX_ATTEMPTS_PER_CODE = 5
export const MAX_ACTIVE_CHALLENGES = 3
/** Per user and per LIMIT_WINDOW_MS, across all challenges. */
export const MAX_SENDS_PER_WINDOW = 10
export const MAX_FAILURES_PER_WINDOW = 20
export const LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000

const TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 }

interface Device {
  deviceName: string
  platform: string
  clientName: string
}

/** The account a code is bound to. */
export interface OtpSubject {
  userId: string
  email: string
}

type EligibleUser = UserRecord & { email: string }

function isEligible(user: UserRecord | null): user is EligibleUser {
  return user !== null && user.role === 'member' && !user.disabled && user.email !== null
}

function windowState(count: number, startedAt: Date | null, now: Date): { count: number; startedAt: Date } {
  if (!startedAt || now.getTime() - startedAt.getTime() >= LIMIT_WINDOW_MS) return { count: 0, startedAt: now }
  return { count, startedAt }
}

const failures = (limit: EmailOtpLimit | null, now: Date) =>
  windowState(limit?.failCount ?? 0, limit?.failWindowStartedAt ?? null, now)

async function lockUser(tx: Prisma.TransactionClient, id: string): Promise<UserRecord | null> {
  await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${id} FOR UPDATE`
  return tx.user.findUnique({ where: { id } })
}

/**
 * Record a new challenge and reserve one send. Returns the stored address to send to, or null when no
 * mail may go out: unknown or ineligible account, resend cooldown, or an exhausted limit.
 */
export async function createChallenge(input: {
  email: string
  challengeHash: string
  device: Device
  requestedAt: Date
  expiresAt: Date
  hashCode: (subject: OtpSubject) => string
}): Promise<OtpSubject | null> {
  const { requestedAt } = input
  return prisma.$transaction(async (tx) => {
    const found = await tx.user.findUnique({ where: { email: input.email }, select: { id: true } })
    if (!found) return null
    const user = await lockUser(tx, found.id)
    if (!isEligible(user) || user.email !== input.email) return null

    const limit = await tx.emailOtpLimit.findUnique({ where: { userId: user.id } })
    if (limit?.lastSentAt && requestedAt.getTime() - limit.lastSentAt.getTime() < RESEND_COOLDOWN_SEC * 1000) {
      return null
    }
    const sends = windowState(limit?.sendCount ?? 0, limit?.sendWindowStartedAt ?? null, requestedAt)
    if (sends.count >= MAX_SENDS_PER_WINDOW) return null
    if (failures(limit, requestedAt).count >= MAX_FAILURES_PER_WINDOW) return null

    const reserved = { lastSentAt: requestedAt, sendCount: sends.count + 1, sendWindowStartedAt: sends.startedAt }
    await tx.emailOtpLimit.upsert({
      where: { userId: user.id },
      create: { userId: user.id, ...reserved },
      update: reserved
    })

    // Keep the newest still-valid challenges and leave room for this one.
    const keep = await tx.emailOtpChallenge.findMany({
      where: { userId: user.id, expiresAt: { gt: requestedAt } },
      orderBy: { createdAt: 'desc' },
      take: MAX_ACTIVE_CHALLENGES - 1,
      select: { id: true }
    })
    await tx.emailOtpChallenge.deleteMany({ where: { userId: user.id, id: { notIn: keep.map((row) => row.id) } } })

    const subject = { userId: user.id, email: user.email }
    await tx.emailOtpChallenge.create({
      data: {
        challengeHash: input.challengeHash,
        userId: user.id,
        codeHash: input.hashCode(subject),
        ...input.device,
        expiresAt: input.expiresAt
      }
    })
    return subject
  }, TX_OPTIONS)
}

/**
 * Check a code and, on a match, consume every challenge of the user and create the session. Failures
 * return null instead of throwing: a throw would roll back the attempt counters.
 */
export async function redeemChallenge(input: {
  challengeHash: string
  matches: (subject: OtpSubject, codeHash: string) => boolean
  session: { tokenHash: string; expiresAt: Date }
}): Promise<{ user: UserRecord; session: UserSessionRecord } | null> {
  const where = { challengeHash: input.challengeHash }
  return prisma.$transaction(async (tx) => {
    const ref = await tx.emailOtpChallenge.findUnique({ where, select: { userId: true } })
    if (!ref) return null
    const user = await lockUser(tx, ref.userId)
    if (!isEligible(user)) return null

    // Read again under the lock: a concurrent attempt may have consumed or exhausted it.
    const challenge = await tx.emailOtpChallenge.findUnique({ where })
    const now = new Date()
    if (!challenge || challenge.expiresAt <= now || challenge.attempts >= MAX_ATTEMPTS_PER_CODE) return null
    const failed = failures(await tx.emailOtpLimit.findUnique({ where: { userId: user.id } }), now)
    if (failed.count >= MAX_FAILURES_PER_WINDOW) return null

    // Count the attempt as a failure before comparing; a match takes it back below.
    await tx.emailOtpChallenge.update({ where, data: { attempts: { increment: 1 } } })
    const counted = { failCount: failed.count + 1, failWindowStartedAt: failed.startedAt }
    await tx.emailOtpLimit.upsert({
      where: { userId: user.id },
      create: { userId: user.id, ...counted },
      update: counted
    })
    if (!input.matches({ userId: user.id, email: user.email }, challenge.codeHash)) return null

    await tx.emailOtpLimit.update({ where: { userId: user.id }, data: { failCount: failed.count } })
    await tx.emailOtpChallenge.deleteMany({ where: { userId: user.id } })
    const session = await tx.userSession.create({
      data: {
        userId: user.id,
        ...input.session,
        deviceName: challenge.deviceName,
        platform: challenge.platform,
        clientName: challenge.clientName
      }
    })
    return { user, session }
  }, TX_OPTIONS)
}

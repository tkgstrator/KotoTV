// Transactions behind email OTP sign-in. Each one locks the user row before touching that user's
// challenges, limits or sessions. updateUserAtomic takes the same lock first, so an account change and
// a sign-in never interleave. With `allowSignup` an address may have no user row to lock, so the
// transaction starts with the advisory lock that all account changes share.

import type { EmailOtpLimit, Prisma } from '@server/generated/prisma/client'
import { logger as rootLogger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import {
  ACCOUNT_TX_OPTIONS,
  hasActiveAdmin,
  LIMIT_WINDOW_MS,
  lockAccounts,
  resolveVerifiedMember,
  signupUsage
} from '@server/services/account-tx'
import type { UserRecord, UserSessionRecord } from '@server/services/auth-store'

export const RESEND_COOLDOWN_SEC = 60
export const MAX_ATTEMPTS_PER_CODE = 5
export const MAX_ACTIVE_CHALLENGES = 3
/** Per user and per LIMIT_WINDOW_MS, across all challenges. */
export const MAX_SENDS_PER_WINDOW = 10
export const MAX_FAILURES_PER_WINDOW = 20
/**
 * Codes sent to addresses without an account per LIMIT_WINDOW_MS, over the whole server. Members are not
 * counted, so exhausting it stops signups but never keeps the family from signing in.
 */
export const MAX_SIGNUP_SENDS_PER_WINDOW = 50

const logger = rootLogger.child({ module: 'email-otp' })

interface Device {
  deviceName: string
  platform: string
  clientName: string
}

/** What a code is bound to. `userId` is null while the address has no account. */
export interface OtpSubject {
  userId: string | null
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

interface NewChallenge {
  email: string
  challengeHash: string
  device: Device
  requestedAt: Date
  expiresAt: Date
  hashCode: (subject: OtpSubject) => string
}

async function createSignupChallenge(tx: Prisma.TransactionClient, input: NewChallenge): Promise<OtpSubject | null> {
  const { email, requestedAt } = input
  if (!(await hasActiveAdmin(tx))) return null

  const { sends, failures: failed, lastSentAt } = await signupUsage(tx, email, requestedAt)
  if (lastSentAt && requestedAt.getTime() - lastSentAt.getTime() < RESEND_COOLDOWN_SEC * 1000) return null
  if (sends >= MAX_SENDS_PER_WINDOW || failed >= MAX_FAILURES_PER_WINDOW) return null
  const total = await tx.emailOtpSignup.count({
    where: { createdAt: { gt: new Date(requestedAt.getTime() - LIMIT_WINDOW_MS) } }
  })
  if (total >= MAX_SIGNUP_SENDS_PER_WINDOW) {
    logger.warn({ limit: MAX_SIGNUP_SENDS_PER_WINDOW }, 'signup code not sent: daily server-wide limit reached')
    return null
  }

  const active = { email, expiresAt: { gt: requestedAt } }
  const keep = await tx.emailOtpSignup.findMany({
    where: active,
    orderBy: { createdAt: 'desc' },
    take: MAX_ACTIVE_CHALLENGES - 1,
    select: { id: true }
  })
  await tx.emailOtpSignup.updateMany({
    where: { ...active, id: { notIn: keep.map((row) => row.id) } },
    data: { expiresAt: requestedAt }
  })

  const subject = { userId: null, email }
  await tx.emailOtpSignup.create({
    data: {
      challengeHash: input.challengeHash,
      email,
      codeHash: input.hashCode(subject),
      ...input.device,
      expiresAt: input.expiresAt,
      // The cooldown and the limits compare against request times.
      createdAt: requestedAt
    }
  })
  return subject
}

/**
 * Record a new challenge and reserve one send. Returns the stored address to send to, or null when no
 * mail may go out: ineligible account, unknown address without `allowSignup`, resend cooldown, or an
 * exhausted limit.
 */
export async function createChallenge(input: NewChallenge & { allowSignup: boolean }): Promise<OtpSubject | null> {
  const { requestedAt } = input
  return prisma.$transaction(async (tx) => {
    if (input.allowSignup) await lockAccounts(tx)
    const found = await tx.user.findUnique({ where: { email: input.email }, select: { id: true } })
    if (!found) return input.allowSignup ? createSignupChallenge(tx, input) : null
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
  }, ACCOUNT_TX_OPTIONS)
}

interface Redemption {
  challengeHash: string
  matches: (subject: OtpSubject, codeHash: string) => boolean
  session: { tokenHash: string; expiresAt: Date }
}

type Redeemed = { user: UserRecord; session: UserSessionRecord } | null

async function redeemSignup(tx: Prisma.TransactionClient, input: Redemption): Promise<Redeemed> {
  const where = { challengeHash: input.challengeHash }
  const signup = await tx.emailOtpSignup.findUnique({ where })
  const now = new Date()
  if (!signup || signup.expiresAt <= now || signup.attempts >= MAX_ATTEMPTS_PER_CODE) return null
  const { email, deviceName, platform, clientName } = signup
  if ((await signupUsage(tx, email, now)).failures >= MAX_FAILURES_PER_WINDOW) return null

  if (!input.matches({ userId: null, email }, signup.codeHash)) {
    await tx.emailOtpSignup.update({ where, data: { attempts: { increment: 1 } } })
    return null
  }
  await tx.emailOtpSignup.updateMany({ where: { email, expiresAt: { gt: now } }, data: { expiresAt: now } })
  // Usually creates the member, but the address may have gained an account since the code was sent.
  const user = await resolveVerifiedMember(tx, email)
  if (!user) return null
  const session = await tx.userSession.create({
    data: { userId: user.id, ...input.session, deviceName, platform, clientName }
  })
  return { user, session }
}

/**
 * Check a code and, on a match, consume every challenge of the user and create the session. Failures
 * return null instead of throwing: a throw would roll back the attempt counters.
 */
export async function redeemChallenge(input: Redemption & { allowSignup: boolean }): Promise<Redeemed> {
  const where = { challengeHash: input.challengeHash }
  return prisma.$transaction(async (tx) => {
    if (input.allowSignup) await lockAccounts(tx)
    const ref = await tx.emailOtpChallenge.findUnique({ where, select: { userId: true } })
    if (!ref) return input.allowSignup ? redeemSignup(tx, input) : null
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
  }, ACCOUNT_TX_OPTIONS)
}

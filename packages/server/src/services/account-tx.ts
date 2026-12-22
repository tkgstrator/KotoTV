// Building blocks for transactions that decide which account an email address belongs to. Admin changes,
// Cloudflare Access sign-in and email self-signup all take the same advisory lock first, so none of them
// can act on an address while another is reassigning, disabling or creating its account.

import { randomBytes } from 'node:crypto'
import type { Prisma } from '@server/generated/prisma/client'
import type { UserRecord } from '@server/services/auth-store'

const ACCOUNT_ADVISORY_LOCK_ID = 7349123402n

/** Window of the durable email OTP limits, and how long signup rows are kept to enforce them. */
export const LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000

export const ACCOUNT_TX_OPTIONS = { maxWait: 5_000, timeout: 10_000 }

/** Held until the transaction ends. Take it before any row lock to keep a single lock order. */
export async function lockAccounts(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ACCOUNT_ADVISORY_LOCK_ID})`
}

/** Rows also carry the send and failure counters, so they are expired rather than deleted. */
export async function expireSignupCodes(tx: Prisma.TransactionClient, emails: string[]): Promise<void> {
  const now = new Date()
  await tx.emailOtpSignup.updateMany({
    where: { email: { in: emails }, expiresAt: { gt: now } },
    data: { expiresAt: now }
  })
}

/** Void every outstanding sign-in that is bound to one of these addresses instead of to a user. */
export async function invalidatePendingSignIns(
  tx: Prisma.TransactionClient,
  addresses: readonly (string | null)[]
): Promise<void> {
  const emails = addresses.filter((email) => email !== null)
  if (emails.length === 0) return
  await tx.accessAuthCode.deleteMany({ where: { email: { in: emails } } })
  await expireSignupCodes(tx, emails)
}

export async function hasActiveAdmin(tx: Prisma.TransactionClient): Promise<boolean> {
  return (await tx.user.count({ where: { role: 'admin', disabled: false } })) > 0
}

/** What the signup rows of one address amount to within the current limit window. */
export async function signupUsage(tx: Prisma.TransactionClient, email: string, now: Date) {
  const usage = await tx.emailOtpSignup.aggregate({
    where: { email, createdAt: { gt: new Date(now.getTime() - LIMIT_WINDOW_MS) } },
    _count: true,
    _sum: { attempts: true },
    _min: { createdAt: true },
    _max: { createdAt: true }
  })
  return {
    sends: usage._count,
    failures: usage._sum.attempts ?? 0,
    firstSentAt: usage._min.createdAt,
    lastSentAt: usage._max.createdAt
  }
}

/**
 * A well-formed Argon2id hash with a random digest: no password is known to produce it, while checking
 * one still takes the usual time. The parameters match Bun's defaults used by hashPassword.
 */
function unusablePasswordHash(): string {
  const random = () => randomBytes(32).toString('base64').replace(/=+$/, '')
  return `$argon2id$v=19$m=65536,t=2,p=1$${random()}$${random()}`
}

/**
 * Resolve a verified address to its active member, creating an ordinary member if nobody has it.
 * null: the address belongs to a disabled user or an admin, or the server has no active admin.
 * The caller must hold lockAccounts and must have proven control of the normalized address.
 */
export async function resolveVerifiedMember(tx: Prisma.TransactionClient, email: string): Promise<UserRecord | null> {
  const existing = await tx.user.findUnique({ where: { email } })
  if (existing) return existing.role === 'member' && !existing.disabled ? existing : null
  if (!(await hasActiveAdmin(tx))) return null

  // From here on the address uses member codes. A signup code left valid, e.g. when the account comes from
  // Access, would be a second set of guesses that the member's failure counter never sees.
  await expireSignupCodes(tx, [email])
  // Carry the counters over: having just signed up must not grant a fresh set of sends and guesses.
  const { sends, failures, firstSentAt, lastSentAt } = await signupUsage(tx, email, new Date())
  const limit = {
    lastSentAt,
    sendCount: sends,
    sendWindowStartedAt: firstSentAt,
    failCount: failures,
    failWindowStartedAt: firstSentAt
  }
  return tx.user.create({
    data: {
      username: `member-${randomBytes(8).toString('hex')}`,
      // Not derived from the address, which only admins may see.
      displayName: 'メンバー',
      passwordHash: unusablePasswordHash(),
      email,
      role: 'member',
      ...(sends > 0 ? { emailOtpLimit: { create: limit } } : {})
    }
  })
}

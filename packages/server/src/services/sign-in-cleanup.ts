import { describeDbError } from '@server/lib/db-errors'
import { logger as rootLogger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { LIMIT_WINDOW_MS } from '@server/services/account-tx'

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000

const logger = rootLogger.child({ module: 'sign-in-cleanup' })
let timer: ReturnType<typeof setInterval> | null = null

/** Drop sign-in rows, and the addresses in them, once neither a code nor a limit depends on them. */
export async function purgeStaleSignIns(now = new Date()): Promise<void> {
  await prisma.accessAuthCode.deleteMany({ where: { expiresAt: { lte: now } } })
  await prisma.emailOtpSignup.deleteMany({ where: { createdAt: { lte: new Date(now.getTime() - LIMIT_WINDOW_MS) } } })
}

export function startSignInCleanup(): void {
  if (timer) return
  const run = () =>
    purgeStaleSignIns().catch((err) => logger.warn(describeDbError(err), 'failed to purge stale sign-in codes'))
  void run()
  timer = setInterval(run, CLEANUP_INTERVAL_MS)
  timer.unref()
}

export function stopSignInCleanup(): void {
  if (timer) clearInterval(timer)
  timer = null
}

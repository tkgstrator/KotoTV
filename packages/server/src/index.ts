import { mkdir } from 'node:fs/promises'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { ensureDefaultEncodeProfile } from '@server/routes/encode-profiles'
import { startEpgSyncScheduler, stopEpgSyncScheduler } from '@server/services/epg-sync'
import { startRecordingManager, stopRecordingManager } from '@server/services/recording-manager'
import { stopRuleMatcherScheduler } from '@server/services/rule-matcher'
import { streamManager } from '@server/services/stream-manager'

// Safety net: log stray rejections loudly instead of letting them vanish (or crash) silently.
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled promise rejection')
})

if (env.AUTH_MODE === 'disabled') {
  logger.warn('AUTH_MODE=disabled: all API endpoints are unauthenticated')
}

for (const [label, dir] of [
  ['HLS_DIR', env.HLS_DIR],
  ['RECORDINGS_DIR', env.RECORDINGS_DIR]
] as const) {
  try {
    await mkdir(dir, { recursive: true })
  } catch (err) {
    logger.error({ err, [label]: dir }, `failed to create ${label}`)
  }
}

// Crash recovery & single-instance lock must succeed before orphan HLS cleanup, HTTP, EPG sync or polling.
try {
  await startRecordingManager()
} catch (err) {
  logger.error({ err }, 'recording manager failed to start; aborting startup')
  await prisma.$disconnect().catch(() => {})
  process.exit(1)
}

await streamManager.cleanOrphanSessions().catch((err) => {
  logger.warn({ err }, 'orphan HLS cleanup failed')
})

const server = Bun.serve({
  fetch: app.fetch,
  port: env.PORT,
  idleTimeout: 120,
  development: env.NODE_ENV !== 'production',
  error: (err) => {
    logger.error({ err }, 'unhandled server error')
    return new Response('Internal Server Error', { status: 500 })
  }
})

logger.info({ port: server.port }, 'server listening')

// Seed the CPU default profile so the Settings > エンコード tab never
// lands on an empty list; non-blocking.
ensureDefaultEncodeProfile().catch((err) => {
  logger.warn({ err }, 'failed to ensure default encode profile')
})

// Start EPG sync (initial run + 15-min scheduler) only after recording recovery; non-blocking
startEpgSyncScheduler()

let shuttingDown = false

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  logger.info({ signal }, 'graceful shutdown started')

  const hardTimeout = setTimeout(() => {
    logger.error('graceful shutdown timed out; forcing exit')
    process.exit(1)
  }, 15_000)
  hardTimeout.unref()

  const results = await Promise.allSettled([
    stopEpgSyncScheduler(),
    stopRuleMatcherScheduler(),
    stopRecordingManager(),
    streamManager.shutdownAll()
  ])
  for (const res of results) {
    if (res.status === 'rejected') {
      logger.error({ err: res.reason }, 'subsystem shutdown error')
    }
  }

  try {
    await server.stop(true)
  } catch (err) {
    logger.error({ err }, 'failed to stop HTTP server cleanly')
  }

  try {
    await prisma.$disconnect()
  } catch (err) {
    logger.error({ err }, 'failed to disconnect Prisma')
  }

  clearTimeout(hardTimeout)
  process.exit(0)
}

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM')
})
process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT')
})

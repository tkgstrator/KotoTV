import { mkdir } from 'node:fs/promises'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { ensureDefaultEncodeProfile } from '@server/routes/encode-profiles'
import { recoverEncodeJobs, startEncodeQueue, stopEncodeQueue } from '@server/services/encode-queue'
import { startEpgSyncScheduler, stopEpgSyncScheduler } from '@server/services/epg-sync'
import { startMirakcSseSubscriber, stopMirakcSseSubscriber } from '@server/services/mirakc-sse'
import { registerLeaderStopHook, releaseRecordingManagerLock } from '@server/services/recording-lock'
import { startRecordingManager, stopRecordingManager } from '@server/services/recording-manager'
import { stopRuleMatcherScheduler } from '@server/services/rule-matcher'
import { loadServerSettings } from '@server/services/server-settings'
import { startSignInCleanup, stopSignInCleanup } from '@server/services/sign-in-cleanup'
import { streamManager } from '@server/services/stream-manager'
import { initWebhookNotifier, stopWebhookNotifier } from '@server/services/webhook-notifier'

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

// Webhooks first: crash-resumed / salvaged recordings emit events during startRecordingManager().
initWebhookNotifier()

// Leader stop hooks are registered BEFORE boot recovery so an early advisory-lock loss fences EVERY
// leader subsystem (they run in parallel with the recording-writer suspend). All stop functions are
// idempotent (no-ops until their start functions run). Stream sessions write under RECORDINGS_DIR
// (.hls-cache / .hls-chase), so they are torn down on lock loss too.
registerLeaderStopHook(stopEncodeQueue)
registerLeaderStopHook(stopMirakcSseSubscriber)
registerLeaderStopHook(stopEpgSyncScheduler)
registerLeaderStopHook(stopRuleMatcherScheduler)
registerLeaderStopHook(() => streamManager.shutdownAll())

// Crash recovery & single-instance lock must succeed before orphan HLS cleanup, HTTP, EPG sync or polling.
try {
  await startRecordingManager()
} catch (err) {
  logger.error({ err }, 'recording manager failed to start; aborting startup')
  await stopWebhookNotifier().catch(() => {})
  await prisma.$disconnect().catch(() => {})
  process.exit(1)
}

// Leader lock is held: requeue interrupted jobs and sweep durable pending deletes / temp outputs
// (phase2_design_final.md §5: encode recovery precedes the orphan HLS sweep).
await recoverEncodeJobs().catch((err) => {
  logger.error({ err }, 'encode job recovery failed')
})

// Persisted server settings (e.g. encode concurrency) before the encode queue's first drain.
await loadServerSettings().catch((err) => {
  logger.warn({ err }, 'failed to load server settings; using env defaults')
})

// Sweeps HLS_DIR/<uuid> and RECORDINGS_DIR/.hls-chase/*.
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
// Real-time mirakc /events subscriber (skipped when mocked/disabled) and the post-recording encode queue.
startMirakcSseSubscriber()
startEncodeQueue()
startSignInCleanup()

let shuttingDown = false

function logSettled(results: PromiseSettledResult<unknown>[]): void {
  for (const res of results) {
    if (res.status === 'rejected') {
      logger.error({ err: res.reason }, 'subsystem shutdown error')
    }
  }
}

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  logger.info({ signal }, 'graceful shutdown started')

  const hardTimeout = setTimeout(() => {
    logger.error('graceful shutdown timed out; forcing exit')
    process.exit(1)
  }, 15_000)
  hardTimeout.unref()
  stopSignInCleanup()

  // Phase 1: drain every leader subsystem (in-flight syncs / encodes / recordings) AND every stream
  // session (FFmpeg writers into RECORDINGS_DIR/.hls-cache + .hls-chase; admission closes first) WHILE
  // still holding the advisory lock, so no second instance can take over mid-write.
  logSettled(
    await Promise.allSettled([
      stopMirakcSseSubscriber(),
      stopEpgSyncScheduler(),
      stopRuleMatcherScheduler(),
      stopEncodeQueue(),
      stopRecordingManager({ releaseLock: false }),
      streamManager.shutdownAll()
    ])
  )

  // Phase 2: release the PostgreSQL advisory lock strictly last, after all writers are gone.
  try {
    await releaseRecordingManagerLock()
  } catch (err) {
    logger.error({ err }, 'failed to release recording manager lock')
  }

  // Phase 3: non-leader work — webhook flush, HTTP, DB.
  try {
    await stopWebhookNotifier()
  } catch (err) {
    logger.error({ err }, 'failed to stop webhook notifier cleanly')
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

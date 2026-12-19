// Recording manager: schedule-based raw MPEG-TS recording lifecycle.
// Streams directly from mirakc (X-Mirakurun-Priority: 10) into .tmp.ts -> .ts
// with zero FFmpeg overhead, crash recovery, reconnect retries, and 24h timer window.

import { mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { emitRecordingEvent } from '@server/routes/recordings'
import { mirakcClient } from '@server/services/mirakc-client'
import {
  ensureRecordingThumbnail,
  isActiveTempFile,
  markThumbnailServiceStopping,
  startThumbnailBackfill,
  stopThumbnailService
} from '@server/services/recording-thumbnail'

const DB_POLL_INTERVAL_MS = 30_000
/** Periodic retry sweep so recordings whose post-recording extraction failed recover after cooldown. */
const THUMBNAIL_BACKFILL_INTERVAL_MS = 30 * 60 * 1000
/** Only arm setTimeout for schedules within the next 24h (avoids 24.8-day 32-bit overflow). */
const SCHEDULE_HORIZON_MS = 24 * 60 * 60 * 1000
/** Minimum remaining duration to start a catch-up recording after restart/delay. */
const MIN_CATCHUP_REMAINING_MS = 60_000
const MAX_RECONNECT_RETRIES = 5
const RECORDING_PRIORITY = 10

const rmgrLogger = logger.child({ module: 'recording-manager' })

// ---------------------------------------------------------------------------
// Types & in-memory state
// ---------------------------------------------------------------------------

type SchedulableRecord = {
  id: string
  channelId: string
  title: string
  startAt: Date
  endAt: Date
  encodeProfileId: string | null
}

type ActiveRecording = {
  scheduleId: string
  recordingId: string
  abortController: AbortController
  endTimer: ReturnType<typeof setTimeout>
  tmpPath: string
  finalPath: string
  startedAt: Date
  /** Resolves when the download loop exits. */
  streamDone: Promise<void>
  /** Ensures finalisation executes at most once. */
  finalisePromise: Promise<void> | null
  interruptedReason: string | null
  bytesWritten: number
}

const activeRecordings = new Map<string, ActiveRecording>()
const pendingTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; startAtMs: number; endAtMs: number }>()

let pollTimer: ReturnType<typeof setInterval> | null = null
let backfillTimer: ReturnType<typeof setInterval> | null = null
let managerStopped = false

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function startRecordingManager(): void {
  managerStopped = false
  rmgrLogger.info('recording manager starting')

  void (async () => {
    await recoverCrashedRecordings()
    await loadAndScheduleAll()
    // Strictly after the .tmp.jpg sweep in recoverCrashedRecordings so the two never race.
    if (!managerStopped) {
      void startThumbnailBackfill()
      backfillTimer = setInterval(() => {
        if (!managerStopped) {
          void startThumbnailBackfill()
        }
      }, THUMBNAIL_BACKFILL_INTERVAL_MS)
      backfillTimer.unref?.()
    }
  })()

  pollTimer = setInterval(() => {
    if (!managerStopped) {
      void loadAndScheduleAll()
    }
  }, DB_POLL_INTERVAL_MS)
  pollTimer.unref?.()
}

export async function stopRecordingManager(): Promise<void> {
  managerStopped = true
  // First: block new FFmpeg thumbnail spawns while active recordings finalise below.
  markThumbnailServiceStopping()
  if (pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (backfillTimer !== null) {
    clearInterval(backfillTimer)
    backfillTimer = null
  }

  for (const [id, entry] of pendingTimers) {
    clearTimeout(entry.timer)
    pendingTimers.delete(id)
  }

  const stops = [...activeRecordings.values()].map((rec) => stopRecording(rec, 'server_shutdown'))
  await Promise.allSettled(stops)
  await stopThumbnailService()

  rmgrLogger.info('recording manager stopped')
}

/** Cancel a pending schedule timer immediately (called on schedule cancel / rule delete). */
export function cancelScheduleTimer(scheduleId: string): void {
  const existing = pendingTimers.get(scheduleId)
  if (existing) {
    clearTimeout(existing.timer)
    pendingTimers.delete(scheduleId)
  }
}

/** Re-arm a pending schedule timer after an EPG shift or newly created manual schedule. */
export function resyncScheduleTimer(schedule: SchedulableRecord): void {
  cancelScheduleTimer(schedule.id)
  if (managerStopped || activeRecordings.has(schedule.id)) return
  armScheduleIfDueSoon(schedule, Date.now())
}

/** Stop an in-progress recording cleanly and save the recorded portion as completed. */
export async function stopActiveRecording(scheduleId: string): Promise<boolean> {
  const active = activeRecordings.get(scheduleId)
  if (!active) return false
  await stopRecording(active, 'user_stopped')
  return true
}

// ---------------------------------------------------------------------------
// Startup crash recovery
// ---------------------------------------------------------------------------

async function recoverCrashedRecordings(): Promise<void> {
  try {
    const stuckSchedules = await prisma.recordingSchedule.findMany({
      where: { status: 'recording' },
      select: { id: true }
    })
    const stuckRecordings = await prisma.recording.findMany({
      where: { status: 'recording' },
      select: { id: true, scheduleId: true }
    })

    if (stuckSchedules.length > 0 || stuckRecordings.length > 0) {
      await prisma.$transaction([
        prisma.recordingSchedule.updateMany({
          where: { status: 'recording' },
          data: { status: 'failed', failureReason: 'server_restart' }
        }),
        prisma.recording.updateMany({
          where: { status: 'recording' },
          data: { status: 'failed', endedAt: new Date() }
        })
      ])
      rmgrLogger.warn(
        { stuckSchedules: stuckSchedules.length, stuckRecordings: stuckRecordings.length },
        'recovered stuck recording rows after restart'
      )
    }
  } catch (err) {
    rmgrLogger.warn({ err }, 'failed to recover stuck recording rows on startup')
  }

  // Clean leftover temporary files from crashed recordings / thumbnail extraction
  try {
    const [entries, realDir] = await Promise.all([
      readdir(env.RECORDINGS_DIR),
      realpath(env.RECORDINGS_DIR).catch(() => env.RECORDINGS_DIR)
    ])
    for (const name of entries) {
      if (name.endsWith('.tmp.ts') || name.endsWith('.tmp.mp4') || name.endsWith('.tmp.jpg')) {
        const fullPath = path.join(env.RECORDINGS_DIR, name)
        if (name.endsWith('.tmp.jpg') && (isActiveTempFile(fullPath) || isActiveTempFile(path.join(realDir, name)))) {
          continue
        }
        await rm(fullPath, { force: true }).catch(() => {})
        rmgrLogger.info({ name }, 'removed leftover temporary recording file')
      }
    }
  } catch {
    // RECORDINGS_DIR may not exist yet
  }
}

// ---------------------------------------------------------------------------
// Schedule loading
// ---------------------------------------------------------------------------

async function loadAndScheduleAll(): Promise<void> {
  let schedules: SchedulableRecord[]
  const now = Date.now()
  const horizon = new Date(now + SCHEDULE_HORIZON_MS)

  try {
    schedules = await prisma.recordingSchedule.findMany({
      where: {
        status: 'pending',
        startAt: { lte: horizon }
      },
      select: { id: true, channelId: true, title: true, startAt: true, endAt: true, encodeProfileId: true }
    })
  } catch (err) {
    rmgrLogger.warn({ err }, 'failed to load pending recording schedules')
    return
  }

  // Prune timers for schedules that were deleted or changed out of pending
  const liveIds = new Set(schedules.map((s) => s.id))
  for (const [id, entry] of pendingTimers) {
    if (!liveIds.has(id)) {
      clearTimeout(entry.timer)
      pendingTimers.delete(id)
    }
  }

  for (const schedule of schedules) {
    if (activeRecordings.has(schedule.id)) continue

    const existing = pendingTimers.get(schedule.id)
    if (existing) {
      // Re-arm if EPG shift changed startAt or endAt
      if (existing.startAtMs === schedule.startAt.getTime() && existing.endAtMs === schedule.endAt.getTime()) {
        continue
      }
      clearTimeout(existing.timer)
      pendingTimers.delete(schedule.id)
    }

    armScheduleIfDueSoon(schedule, now)
  }
}

function armScheduleIfDueSoon(schedule: SchedulableRecord, now: number): void {
  const startMs = schedule.startAt.getTime()
  const endMs = schedule.endAt.getTime()
  const delayMs = startMs - now

  if (delayMs > SCHEDULE_HORIZON_MS) return

  if (delayMs < 0) {
    const remainingMs = endMs - now
    if (remainingMs >= MIN_CATCHUP_REMAINING_MS) {
      rmgrLogger.info(
        { scheduleId: schedule.id, title: schedule.title, remainingSec: Math.round(remainingMs / 1000) },
        'starting catch-up recording for in-progress schedule'
      )
      void fireRecording(schedule)
    } else {
      rmgrLogger.warn({ scheduleId: schedule.id, title: schedule.title }, 'schedule missed start — marking failed')
      void markScheduleFailed(schedule.id, 'missed_start')
    }
    return
  }

  rmgrLogger.info(
    { scheduleId: schedule.id, title: schedule.title, startAt: schedule.startAt, delayMs },
    'registering recording schedule'
  )

  const timer = setTimeout(() => {
    pendingTimers.delete(schedule.id)
    void fireRecording(schedule)
  }, delayMs)
  timer.unref?.()

  pendingTimers.set(schedule.id, { timer, startAtMs: startMs, endAtMs: endMs })
}

// ---------------------------------------------------------------------------
// Recording lifecycle (pure Bun fetch -> raw MPEG-TS .ts, zero FFmpeg)
// ---------------------------------------------------------------------------

function buildSafeFilename(startedAt: Date, scheduleId: string, title: string): string {
  const timestamp = startedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const shortId = scheduleId.slice(0, 8)
  const cleaned = title
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control characters for safe filenames
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .trim()
  const prefix = `${timestamp}_${shortId}_`
  const maxTitleBytes = 160

  let truncated = ''
  let bytes = 0
  for (const ch of cleaned || 'recording') {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxTitleBytes) break
    truncated += ch
    bytes += chBytes
  }
  return `${prefix}${truncated}`
}

async function fireRecording(schedule: SchedulableRecord): Promise<void> {
  const { id: scheduleId, channelId, title, endAt } = schedule

  if (activeRecordings.has(scheduleId) || managerStopped) return

  // 1. Atomic CAS: only transition pending -> recording (guards against cancel/double-fire race)
  try {
    const claimed = await prisma.recordingSchedule.updateMany({
      where: { id: scheduleId, status: 'pending' },
      data: { status: 'recording' }
    })
    if (claimed.count === 0) {
      rmgrLogger.info({ scheduleId }, 'schedule no longer pending — skipping recording')
      return
    }
    emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: 'recording' })
  } catch (err) {
    rmgrLogger.error({ scheduleId, err }, 'failed to claim schedule for recording')
    return
  }

  // 2. Ensure RECORDINGS_DIR exists
  try {
    await mkdir(env.RECORDINGS_DIR, { recursive: true })
  } catch (err) {
    rmgrLogger.error({ scheduleId, dir: env.RECORDINGS_DIR, err }, 'failed to create RECORDINGS_DIR')
    await markScheduleFailed(scheduleId, 'disk_error')
    return
  }

  const startedAt = new Date()
  const basename = buildSafeFilename(startedAt, scheduleId, title)
  const tmpPath = path.join(env.RECORDINGS_DIR, `${basename}.tmp.ts`)
  const finalPath = path.join(env.RECORDINGS_DIR, `${basename}.ts`)

  // 3. Create Recording row
  let recordingId: string
  try {
    const row = await prisma.recording.create({
      data: {
        scheduleId,
        channelId,
        title,
        startedAt,
        status: 'recording'
      }
    })
    recordingId = row.id
    emitRecordingEvent({ type: 'status-changed', recordingId, status: 'recording' })
  } catch (err) {
    rmgrLogger.error({ scheduleId, err }, 'failed to create Recording row')
    await markScheduleFailed(scheduleId, 'db_error')
    return
  }

  const abortController = new AbortController()
  const msUntilEnd = Math.max(0, endAt.getTime() - Date.now())
  const endTimer = setTimeout(() => {
    rmgrLogger.info({ scheduleId, recordingId }, 'endAt reached — stopping TS stream')
    abortController.abort(new Error('end_reached'))
  }, msUntilEnd)
  endTimer.unref?.()

  const active: ActiveRecording = {
    scheduleId,
    recordingId,
    abortController,
    endTimer,
    tmpPath,
    finalPath,
    startedAt,
    streamDone: Promise.resolve(),
    finalisePromise: null,
    interruptedReason: null,
    bytesWritten: 0
  }

  activeRecordings.set(scheduleId, active)

  // 4. Stream raw MPEG-TS directly from mirakc to disk with automatic retry on disconnect
  active.streamDone = runDirectTsRecording(active, endAt).finally(() => {
    void finaliseRecording(active)
  })
}

async function runDirectTsRecording(active: ActiveRecording, endAt: Date): Promise<void> {
  const { scheduleId, recordingId, tmpPath, abortController } = active
  const schedule = await prisma.recordingSchedule.findUnique({
    where: { id: scheduleId },
    select: { channelId: true }
  })
  const channelId = schedule?.channelId
  if (!channelId) {
    active.interruptedReason = 'schedule_missing'
    return
  }

  const writer = Bun.file(tmpPath).writer()
  let attempt = 0

  try {
    while (!abortController.signal.aborted && Date.now() < endAt.getTime()) {
      let openResult: Awaited<ReturnType<typeof mirakcClient.openLiveStream>> | null = null
      try {
        openResult = await mirakcClient.openLiveStream(channelId, abortController.signal, {
          priority: RECORDING_PRIORITY
        })
        attempt = 0

        const reader = openResult.stream.getReader()
        try {
          for (;;) {
            if (abortController.signal.aborted) break
            const { value, done } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              writer.write(value)
              active.bytesWritten += value.byteLength
            }
          }
        } finally {
          await reader.cancel().catch(() => {})
        }
      } catch (err) {
        if (abortController.signal.aborted) break
        attempt += 1
        rmgrLogger.warn({ scheduleId, recordingId, attempt, err }, 'recording TS stream interrupted; retrying')
        if (attempt > MAX_RECONNECT_RETRIES) {
          active.interruptedReason = 'stream_failed'
          break
        }
        const backoffMs = Math.min(5_000, 1_000 * 2 ** (attempt - 1))
        await sleepWithAbort(backoffMs, abortController.signal)
      } finally {
        if (openResult) {
          await openResult.cancel().catch(() => {})
        }
      }

      // If stream ended cleanly before endAt without abort, retry briefly in case of mirakc blip
      if (!abortController.signal.aborted && Date.now() + 2_000 < endAt.getTime()) {
        attempt += 1
        if (attempt > MAX_RECONNECT_RETRIES) {
          active.interruptedReason = 'stream_ended_early'
          break
        }
        await sleepWithAbort(1_000, abortController.signal)
      }
    }
  } finally {
    abortController.abort()
    try {
      await writer.end()
    } catch (err) {
      rmgrLogger.warn({ scheduleId, recordingId, err }, 'failed to flush recording file writer')
    }
  }
}

function finaliseRecording(active: ActiveRecording): Promise<void> {
  if (active.finalisePromise) return active.finalisePromise

  active.finalisePromise = (async () => {
    const { scheduleId, recordingId, endTimer, tmpPath, finalPath, startedAt } = active

    clearTimeout(endTimer)
    activeRecordings.delete(scheduleId)

    const endedAt = new Date()
    const durationSec = Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000))

    let fileSize: number | null = null
    let actualFinalPath: string | null = null

    try {
      const tmpStat = await stat(tmpPath)
      if (tmpStat.size > 0) {
        await rename(tmpPath, finalPath)
        fileSize = tmpStat.size
        actualFinalPath = finalPath
      } else {
        await rm(tmpPath, { force: true }).catch(() => {})
      }
    } catch (err) {
      rmgrLogger.warn({ scheduleId, recordingId, tmpPath, err }, 'recording tmp file missing or unreadable')
    }

    const failed =
      actualFinalPath === null ||
      fileSize === null ||
      fileSize === 0 ||
      (active.interruptedReason !== null &&
        active.interruptedReason !== 'server_shutdown' &&
        active.interruptedReason !== 'user_stopped')

    const finalRecordingStatus = failed ? ('failed' as const) : ('completed' as const)
    const finalScheduleStatus = failed ? ('failed' as const) : ('completed' as const)
    const failureReason = failed
      ? (active.interruptedReason ?? (fileSize === 0 || fileSize === null ? 'empty_recording' : 'recording_failed'))
      : null

    try {
      await prisma.$transaction([
        prisma.recording.update({
          where: { id: recordingId },
          data: {
            endedAt,
            filePath: actualFinalPath,
            sizeBytes: fileSize !== null ? BigInt(fileSize) : null,
            durationSec,
            status: finalRecordingStatus
          }
        }),
        prisma.recordingSchedule.update({
          where: { id: scheduleId },
          data: {
            status: finalScheduleStatus,
            ...(failureReason ? { failureReason } : {})
          }
        })
      ])

      emitRecordingEvent({ type: 'status-changed', recordingId, status: finalRecordingStatus })
      emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: finalScheduleStatus })

      rmgrLogger.info(
        { scheduleId, recordingId, status: finalRecordingStatus, durationSec, sizeBytes: fileSize, failureReason },
        'recording finalised'
      )
    } catch (err) {
      rmgrLogger.error({ scheduleId, recordingId, err }, 'failed to persist recording finalisation')
    }

    if (!failed && actualFinalPath !== null) {
      void ensureRecordingThumbnail({
        id: recordingId,
        filePath: actualFinalPath,
        durationSec,
        status: 'completed',
        thumbnailUrl: null
      })
    }
  })()

  return active.finalisePromise
}

async function stopRecording(active: ActiveRecording, reason: string): Promise<void> {
  rmgrLogger.info(
    { scheduleId: active.scheduleId, recordingId: active.recordingId, reason },
    'stopping active recording'
  )
  clearTimeout(active.endTimer)
  active.interruptedReason = reason
  active.abortController.abort(new Error(reason))
  await active.streamDone.catch(() => {})
  await finaliseRecording(active)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function markScheduleFailed(scheduleId: string, reason: string): Promise<void> {
  try {
    await prisma.recordingSchedule.updateMany({
      where: { id: scheduleId, status: { in: ['pending', 'recording'] } },
      data: { status: 'failed', failureReason: reason }
    })
    emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: 'failed' })
  } catch (err) {
    rmgrLogger.warn({ scheduleId, reason, err }, 'failed to mark schedule as failed')
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

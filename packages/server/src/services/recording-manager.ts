// Recording manager: schedule-based raw MPEG-TS recording lifecycle.
// Streams directly from mirakc (X-Mirakurun-Priority: 10) into .tmp.ts -> .ts with zero FFmpeg,
// a per-schedule starting -> streaming -> stopping -> finalising state machine, startup crash
// recovery (recording-recovery), graceful suspend on shutdown, and live EPG end-time extension.

import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { notifyEncodeActivityChanged } from '@server/services/encode-hooks'
import { emitRecordingEvent } from '@server/services/recording-events'
import {
  acquireRecordingManagerLock,
  isLeaderLockHeld,
  releaseRecordingManagerLock
} from '@server/services/recording-lock'
import {
  MIN_CATCHUP_REMAINING_MS,
  type ResumeTarget,
  reconcileStoppedOrphan,
  recoverCrashedRecordings
} from '@server/services/recording-recovery'
import {
  type ActiveRecording,
  armEndTimer,
  clampRecordingEndAt,
  commitFinalisation,
  createActive,
  type ResumeInfo,
  runRecordingSession
} from '@server/services/recording-session'
import {
  markThumbnailServiceStopping,
  startThumbnailBackfill,
  stopThumbnailService
} from '@server/services/recording-thumbnail'
import type { ExtendRecordingResult, SchedulableRecord } from '@server/services/recording-types'
import type { RecordingStopMode } from '@server/services/recording-writer'

export { clampRecordingEndAt }

const DB_POLL_INTERVAL_MS = 30_000
/** Periodic retry sweep so recordings whose post-recording extraction failed recover after cooldown. */
const THUMBNAIL_BACKFILL_INTERVAL_MS = 30 * 60 * 1000
/** Only arm setTimeout for schedules within the next 24h (avoids 24.8-day 32-bit overflow). */
const SCHEDULE_HORIZON_MS = 24 * 60 * 60 * 1000
const LATE_START_GRACE_MS = 30_000

const rmgrLogger = logger.child({ module: 'recording-manager' })

const activeRecordings = new Map<string, ActiveRecording>()
const pendingTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; startAtMs: number; endAtMs: number }>()

let pollTimer: ReturnType<typeof setInterval> | null = null
let backfillTimer: ReturnType<typeof setInterval> | null = null
let managerStopped = false
let startPromise: Promise<void> | null = null
/** Already resolved when the manager was never started, so routes/tests never hang. */
let recoveryReady: Promise<void> = Promise.resolve()

const SCHEDULE_SELECT = {
  id: true,
  channelId: true,
  title: true,
  startAt: true,
  endAt: true,
  ruleId: true,
  encodeProfileId: true
} as const

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Acquire the single-instance lock, recover crashed recordings, then arm timers and start polling. */
export function startRecordingManager(): Promise<void> {
  if (startPromise) return startPromise
  managerStopped = false
  let markReady: () => void = () => {}
  recoveryReady = new Promise<void>((resolve) => {
    markReady = resolve
  })
  rmgrLogger.info('recording manager starting')
  startPromise = (async () => {
    try {
      // Lock loss: writers are suspended (no finalise / rename / DB completion) IN PARALLEL with the other
      // leader stop hooks under one bounded timeout, then the process exits (fail closed).
      await acquireRecordingManagerLock(
        () => process.exit(1),
        () => stopRecordingManager({ releaseLock: false, suspendAll: true })
      )
    } catch (err) {
      managerStopped = true
      startPromise = null
      markReady()
      rmgrLogger.fatal({ err }, 'refusing to start recording manager (advisory lock unavailable)')
      throw err
    }
    try {
      await recoverCrashedRecordings({ resume: resumeRecording })
    } catch (err) {
      rmgrLogger.error({ err }, 'startup crash recovery failed')
    } finally {
      markReady()
    }
    if (managerStopped || !isLeaderLockHeld()) return
    await loadAndScheduleAll()
    if (managerStopped) return
    // Strictly after the temp-file sweep in recovery so the two never race.
    void startThumbnailBackfill()
    backfillTimer = setInterval(() => {
      if (!managerStopped) void startThumbnailBackfill()
    }, THUMBNAIL_BACKFILL_INTERVAL_MS)
    backfillTimer.unref?.()
    pollTimer = setInterval(() => {
      if (!managerStopped) void loadAndScheduleAll()
    }, DB_POLL_INTERVAL_MS)
    pollTimer.unref?.()
  })()
  return startPromise
}

/** Resolves once startup crash recovery has finished (immediately when the manager was never started). */
export function waitForRecordingRecovery(): Promise<void> {
  return recoveryReady
}

/**
 * Graceful shutdown: still-on-air recordings are suspended (flushed + datasynced, DB left at
 * 'recording' so the next start resumes appending); recordings with < 60s left are finalised.
 * Pass `{ releaseLock: false }` when other leader subsystems are still draining; the caller then
 * releases the advisory lock strictly last via `releaseRecordingManagerLock()`. `suspendAll` (lock loss)
 * suspends every recording so no finalisation is committed by a process that is no longer the leader.
 */
export async function stopRecordingManager(opts: { releaseLock?: boolean; suspendAll?: boolean } = {}): Promise<void> {
  const { releaseLock = true, suspendAll = false } = opts
  managerStopped = true
  markThumbnailServiceStopping()
  if (pollTimer !== null) clearInterval(pollTimer)
  if (backfillTimer !== null) clearInterval(backfillTimer)
  pollTimer = null
  backfillTimer = null
  for (const [id, entry] of pendingTimers) {
    clearTimeout(entry.timer)
    pendingTimers.delete(id)
  }

  const now = Date.now()
  const stops = [...activeRecordings.values()].map((active) =>
    suspendAll || active.endAtMs - now >= MIN_CATCHUP_REMAINING_MS
      ? stopRecording(active, 'server_suspend', null)
      : stopRecording(active, 'end_reached', 'server_shutdown')
  )
  await Promise.allSettled(stops)
  await stopThumbnailService()
  if (releaseLock) await releaseRecordingManagerLock()
  startPromise = null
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

export function isRecordingActive(scheduleId: string): boolean {
  return activeRecordings.has(scheduleId)
}

export const isActiveRecording = isRecordingActive

/** True while an in-memory recording session writes to the Recording row `recordingId`. */
export function isRecordingActiveByRecordingId(recordingId: string): boolean {
  for (const active of activeRecordings.values()) {
    if (active.recordingId === recordingId) return true
  }
  return false
}

/** Number of in-memory recording sessions (encode idle gating). */
export function activeRecordingCount(): number {
  return activeRecordings.size
}

/** Move an active recording's deadline (EPG overrun). Never re-arms a timer after abort/stop. */
export function extendActiveRecording(scheduleId: string, nextEndAt: Date, nextTitle?: string): ExtendRecordingResult {
  const active = activeRecordings.get(scheduleId)
  if (!active) return { ok: false, reason: 'not_active' }
  if (active.abortController.signal.aborted || active.phase === 'stopping' || active.phase === 'finalising') {
    return { ok: false, reason: 'stopping' }
  }
  if (nextTitle) active.title = nextTitle
  const effectiveEndAt = clampRecordingEndAt(active.startedAt, nextEndAt)
  if (effectiveEndAt.getTime() === active.endAtMs) return { ok: true, effectiveEndAt, changed: false }
  active.endAtMs = effectiveEndAt.getTime()
  if (active.phase === 'streaming') armEndTimer(active)
  return { ok: true, effectiveEndAt, changed: true }
}

/** Stop an in-progress recording and save what was recorded (or reconcile a stale DB-only recording). */
export async function stopActiveRecording(scheduleId: string, reason = 'user_stopped'): Promise<boolean> {
  const active = activeRecordings.get(scheduleId)
  if (!active) return reconcileStoppedOrphan(scheduleId)
  await stopRecording(active, 'user_stop', reason)
  return true
}

// ---------------------------------------------------------------------------
// Schedule loading
// ---------------------------------------------------------------------------

async function loadAndScheduleAll(): Promise<void> {
  await recoveryReady
  if (managerStopped || !isLeaderLockHeld()) return
  const now = Date.now()
  let schedules: SchedulableRecord[]
  try {
    schedules = await prisma.recordingSchedule.findMany({
      where: { status: 'pending', startAt: { lte: new Date(now + SCHEDULE_HORIZON_MS) } },
      select: SCHEDULE_SELECT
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
      if (existing.startAtMs === schedule.startAt.getTime() && existing.endAtMs === schedule.endAt.getTime()) continue
      clearTimeout(existing.timer)
      pendingTimers.delete(schedule.id)
    }
    armScheduleIfDueSoon(schedule, now)
  }
}

function armScheduleIfDueSoon(schedule: SchedulableRecord, now: number): void {
  const startMs = schedule.startAt.getTime()
  const delayMs = startMs - now
  if (delayMs > SCHEDULE_HORIZON_MS) return
  if (delayMs < 0) {
    if (schedule.endAt.getTime() - now >= MIN_CATCHUP_REMAINING_MS) {
      rmgrLogger.info({ scheduleId: schedule.id, title: schedule.title }, 'starting catch-up recording')
      void fireRecording(schedule)
    } else {
      rmgrLogger.warn({ scheduleId: schedule.id, title: schedule.title }, 'schedule missed start — marking failed')
      void markScheduleFailed(schedule.id, 'missed_start')
    }
    return
  }
  const timer = setTimeout(() => {
    pendingTimers.delete(schedule.id)
    void fireRecording(schedule)
  }, delayMs)
  timer.unref?.()
  pendingTimers.set(schedule.id, { timer, startAtMs: startMs, endAtMs: schedule.endAt.getTime() })
}

// ---------------------------------------------------------------------------
// Recording lifecycle
// ---------------------------------------------------------------------------

function launch(active: ActiveRecording, resume: ResumeInfo | null): void {
  active.streamDone = runRecordingSession(active, resume)
  active.streamDone
    .then(() => finaliseRecording(active))
    .catch((err) => rmgrLogger.error({ scheduleId: active.scheduleId, err }, 'recording lifecycle chain failed'))
}

async function fireRecording(schedule: SchedulableRecord): Promise<void> {
  if (managerStopped || !isLeaderLockHeld() || activeRecordings.has(schedule.id)) return
  let claimed: (SchedulableRecord & { startAt: Date }) | undefined
  const claimNow = new Date()
  const dueCutoff = new Date(claimNow.getTime() + 5_000)
  try {
    const rows = await prisma.recordingSchedule.updateManyAndReturn({
      where: { id: schedule.id, status: 'pending', startAt: { lte: dueCutoff }, endAt: { gt: claimNow } },
      data: { status: 'recording' },
      select: SCHEDULE_SELECT
    })
    claimed = rows[0]
  } catch (err) {
    rmgrLogger.error({ scheduleId: schedule.id, err }, 'failed to claim schedule for recording')
    return
  }
  if (!claimed) {
    rmgrLogger.info({ scheduleId: schedule.id }, 'schedule no longer pending — skipping recording')
    return
  }
  const fenced = managerStopped || !isLeaderLockHeld() // stopped / lost leadership during the claim CAS
  if (fenced || activeRecordings.has(claimed.id)) {
    if (fenced) {
      await prisma.recordingSchedule
        .updateMany({ where: { id: claimed.id, status: 'recording' }, data: { status: 'pending' } })
        .catch(() => {})
    }
    return
  }
  // Use the authoritative post-CAS row and register synchronously: zero claim-to-active gap.
  const now = Date.now()
  const active = createActive(claimed, {
    startedAt: new Date(now),
    startedLate: now - claimed.startAt.getTime() > LATE_START_GRACE_MS,
    resumedFromCrash: false,
    recordingId: null
  })
  activeRecordings.set(claimed.id, active)
  emitRecordingEvent({ type: 'schedule-updated', scheduleId: claimed.id, status: 'recording' })
  notifyEncodeActivityChanged()
  launch(active, null)
}

/** Called by crash recovery for still-on-air broadcasts; registers synchronously, then appends. */
function resumeRecording(target: ResumeTarget): void {
  const { schedule, recording } = target
  if (managerStopped || !isLeaderLockHeld() || activeRecordings.has(schedule.id)) return
  const active = createActive(schedule, {
    startedAt: recording.startedAt,
    startedLate: false,
    resumedFromCrash: true,
    recordingId: recording.id
  })
  activeRecordings.set(schedule.id, active)
  notifyEncodeActivityChanged()
  rmgrLogger.info({ scheduleId: schedule.id, recordingId: recording.id }, 'resuming recording after restart')
  launch(active, { recordingId: recording.id, tmpPath: recording.tempFilePath })
}

/** Chain `fn` onto this schedule's lifecycle so stop / finalise never interleave. */
function runSerialized<T>(active: ActiveRecording, fn: () => Promise<T>): Promise<T> {
  const task = active.lifecycleChain.then(fn)
  active.lifecycleChain = task.then(
    () => {},
    () => {}
  )
  return task
}

async function stopRecording(active: ActiveRecording, mode: RecordingStopMode, reason: string | null): Promise<void> {
  await runSerialized(active, async () => {
    if (active.abortController.signal.aborted || active.phase === 'finalising') return
    rmgrLogger.info({ scheduleId: active.scheduleId, mode, reason }, 'stopping active recording')
    active.phase = 'stopping'
    active.stopMode = mode
    if (reason) active.interruptedReason ??= reason
    if (active.endTimer) clearTimeout(active.endTimer)
    active.abortController.abort(new Error(mode))
  })
  await active.streamDone
  await finaliseRecording(active)
}

function finaliseRecording(active: ActiveRecording): Promise<void> {
  if (!active.finalisePromise) {
    active.finalisePromise = runSerialized(active, async () => {
      await active.streamDone
      await commitFinalisation(active)
    })
      .catch((err) => rmgrLogger.error({ scheduleId: active.scheduleId, err }, 'failed to finalise recording'))
      .finally(() => {
        if (activeRecordings.get(active.scheduleId) === active) {
          activeRecordings.delete(active.scheduleId)
          notifyEncodeActivityChanged()
        }
      })
  }
  return active.finalisePromise
}

async function markScheduleFailed(scheduleId: string, reason: string): Promise<void> {
  if (!isLeaderLockHeld()) return
  try {
    const res = await prisma.recordingSchedule.updateMany({
      where: { id: scheduleId, status: 'pending' },
      data: { status: 'failed', failureReason: reason }
    })
    if (res.count > 0) emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: 'failed' })
  } catch (err) {
    rmgrLogger.warn({ scheduleId, reason, err }, 'failed to mark schedule as failed')
  }
}

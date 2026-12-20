// EPG -> schedule propagation (split from epg-sync.ts): prune coverage guard, active-recording
// deadline resolution, EPG time-shift propagation to pending/active schedules, and cancellation of
// schedules whose program vanished. Callers hold `withRuleMatcherLock`.

import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { emitRecordingEvent } from '@server/services/recording-events'
import {
  cancelScheduleTimer,
  clampRecordingEndAt,
  extendActiveRecording,
  isRecordingActive,
  resyncScheduleTimer
} from '@server/services/recording-manager'

/** Below this many stored future programs, any non-empty response may prune. */
const MIN_COVERAGE_BASELINE = 6
/** Required horizon of the incoming EPG before pruning (bounded by the stored horizon). */
const PRUNE_HORIZON_MS = 12 * 60 * 60 * 1000
/** An active recording's deadline may only be pulled in if it stays at least this far in the future. */
const SHORTEN_GRACE_MS = 60_000

const epgLogger = logger.child({ module: 'epg-sync' })

const SCHEDULE_SELECT = {
  id: true,
  channelId: true,
  title: true,
  startAt: true,
  endAt: true,
  ruleId: true,
  encodeProfileId: true,
  marginStartSec: true,
  marginEndSec: true,
  customTime: true
} as const

export type NormalizedProgram = {
  id: string
  channelId: string
  title: string
  description: string | null
  startAt: Date
  endAt: Date
  genres: string[]
}

/** Coverage guard: a partial / truncated EIT response must never prune schedules later in the day. */
export function shouldPruneEpg(args: {
  now: Date
  incomingFutureCount: number
  maxIncomingEndAt: Date | null
  existingFutureCount: number
  existingMaxStartAt: Date | null
}): boolean {
  const { now, incomingFutureCount, maxIncomingEndAt, existingFutureCount, existingMaxStartAt } = args
  if (incomingFutureCount <= 0 || !maxIncomingEndAt) return false
  const enoughPrograms =
    existingFutureCount < MIN_COVERAGE_BASELINE ||
    incomingFutureCount >= Math.max(3, Math.floor(existingFutureCount * 0.5))
  const horizon = Math.min(existingMaxStartAt?.getTime() ?? 0, now.getTime() + PRUNE_HORIZON_MS)
  return enoughPrograms && maxIncomingEndAt.getTime() >= horizon
}

/**
 * Deadline for an active recording after an EPG change. Shortenings are rejected unless they keep
 * the recording running at least SHORTEN_GRACE_MS longer (protects against transient EIT glitches).
 */
export function resolveActiveEndAt(currentEndAt: Date, nextEndAt: Date, startedAt: Date, nowMs: number): Date {
  const shortened = nextEndAt.getTime() < currentEndAt.getTime()
  const target = shortened && nextEndAt.getTime() <= nowMs + SHORTEN_GRACE_MS ? currentEndAt : nextEndAt
  return clampRecordingEndAt(startedAt, target)
}

type TrackedSchedule = Awaited<ReturnType<typeof loadTrackedSchedules>>[number]

function loadTrackedSchedules(channelId: string, programIds: string[]) {
  return prisma.recordingSchedule.findMany({
    where: { channelId, status: { in: ['pending', 'recording'] }, programId: { in: programIds } },
    include: {
      rule: { select: { marginStartMinutes: true, marginEndMinutes: true } },
      recording: { select: { startedAt: true } }
    }
  })
}

/** Returns true when the schedule was a pending row that has just been claimed for recording. */
async function updatePendingSchedule(sched: TrackedSchedule, prog: NormalizedProgram, start: Date, end: Date) {
  if (
    start.getTime() === sched.startAt.getTime() &&
    end.getTime() === sched.endAt.getTime() &&
    prog.title === sched.title
  ) {
    return false
  }
  const rows = await prisma.recordingSchedule.updateManyAndReturn({
    where: { id: sched.id, status: 'pending', updatedAt: sched.updatedAt },
    data: { title: prog.title, startAt: start, endAt: end },
    select: SCHEDULE_SELECT
  })
  const updated = rows[0]
  if (updated) {
    resyncScheduleTimer(updated)
    emitRecordingEvent({ type: 'schedule-updated', scheduleId: updated.id, status: 'pending' })
    return false
  }
  return isRecordingActive(sched.id)
}

async function updateActiveRecording(sched: TrackedSchedule, prog: NormalizedProgram, nextEndAt: Date): Promise<void> {
  const startedAt = sched.recording?.startedAt ?? sched.startAt
  const effective = resolveActiveEndAt(sched.endAt, nextEndAt, startedAt, Date.now())
  if (effective.getTime() !== nextEndAt.getTime() && nextEndAt.getTime() < sched.endAt.getTime()) {
    epgLogger.warn(
      { scheduleId: sched.id, endAt: sched.endAt, proposedEndAt: nextEndAt },
      'rejected EPG shortening of an active recording'
    )
  }
  if (effective.getTime() === sched.endAt.getTime() && prog.title === sched.title) return
  const ext = extendActiveRecording(sched.id, effective, prog.title)
  if (!ext.ok) return
  const res = await prisma.recordingSchedule.updateMany({
    where: { id: sched.id, status: 'recording' },
    data: { endAt: ext.effectiveEndAt, title: prog.title }
  })
  if (res.count > 0) emitRecordingEvent({ type: 'schedule-updated', scheduleId: sched.id, status: 'recording' })
}

/** Propagate EPG time shifts (e.g. baseball overtime) to pending and active schedules. Caller holds the lock. */
export async function propagateScheduleChanges(channelId: string, byProgramId: Map<string, NormalizedProgram>) {
  const schedules = await loadTrackedSchedules(channelId, [...byProgramId.keys()])
  for (const sched of schedules) {
    const prog = byProgramId.get(sched.programId)
    if (!prog || sched.customTime) continue
    if (prog.endAt.getTime() <= prog.startAt.getTime()) continue
    const marginStartSec = sched.rule ? sched.rule.marginStartMinutes * 60 : sched.marginStartSec
    const marginEndSec = sched.rule ? sched.rule.marginEndMinutes * 60 : sched.marginEndSec
    const nextStartAt = new Date(prog.startAt.getTime() - marginStartSec * 1000)
    const nextEndAt = new Date(prog.endAt.getTime() + marginEndSec * 1000)
    try {
      const nowRecording =
        sched.status === 'recording' || (await updatePendingSchedule(sched, prog, nextStartAt, nextEndAt))
      if (nowRecording) await updateActiveRecording(sched, prog, nextEndAt)
    } catch (err) {
      epgLogger.warn({ scheduleId: sched.id, err }, 'failed to propagate EPG change to schedule')
    }
  }
}

export async function cancelVanishedSchedules(channelId: string, staleProgramIds: string[]): Promise<void> {
  if (staleProgramIds.length === 0) return
  const cancelled = await prisma.recordingSchedule.updateManyAndReturn({
    where: { channelId, status: 'pending', customTime: false, programId: { in: staleProgramIds } },
    data: { status: 'cancelled', failureReason: 'program_removed' },
    select: { id: true }
  })
  for (const { id } of cancelled) {
    cancelScheduleTimer(id)
    emitRecordingEvent({ type: 'schedule-updated', scheduleId: id, status: 'cancelled' })
  }
  if (cancelled.length > 0) epgLogger.info({ channelId, count: cancelled.length }, 'cancelled vanished programs')
}

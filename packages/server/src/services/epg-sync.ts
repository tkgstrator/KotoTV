import { extractProgramGenres } from '@server/lib/arib-genre'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { mirakcClient } from '@server/services/mirakc-client'
import { emitRecordingEvent } from '@server/services/recording-events'
import {
  cancelScheduleTimer,
  clampRecordingEndAt,
  extendActiveRecording,
  isRecordingActive,
  resyncScheduleTimer,
  waitForRecordingRecovery
} from '@server/services/recording-manager'
import { runRuleMatcher, withRuleMatcherLock } from '@server/services/rule-matcher'

const SYNC_INTERVAL_MS = 15 * 60 * 1000
const CONCURRENCY = 4
const CHUNK_SIZE = 500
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

type NormalizedProgram = {
  id: string
  channelId: string
  title: string
  description: string | null
  startAt: Date
  endAt: Date
  genres: string[]
}

async function withConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<PromiseSettledResult<void>[]> {
  const results: PromiseSettledResult<void>[] = []
  for (let i = 0; i < items.length; i += limit) {
    const batch = items.slice(i, i + limit)
    const settled = await Promise.allSettled(batch.map(fn))
    results.push(...settled)
  }
  return results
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

async function upsertPrograms(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  normalized: NormalizedProgram[],
  now: Date
): Promise<void> {
  // Bulk upsert via PostgreSQL UNNEST (~50-100x faster than per-row Prisma upserts)
  for (let i = 0; i < normalized.length; i += CHUNK_SIZE) {
    const chunk = normalized.slice(i, i + CHUNK_SIZE)
    await tx.$executeRaw`
      INSERT INTO "programs" ("id", "channel_id", "title", "description", "start_at", "end_at", "genres", "updated_at", "fetched_at")
      SELECT
        u.id, u.channel_id, u.title, u.description, u.start_at, u.end_at,
        ARRAY(SELECT jsonb_array_elements_text(u.genres_json::jsonb)),
        ${now},
        ${now}
      FROM UNNEST(
        ${chunk.map((p) => p.id)}::text[],
        ${chunk.map((p) => p.channelId)}::text[],
        ${chunk.map((p) => p.title)}::text[],
        ${chunk.map((p) => p.description)}::text[],
        ${chunk.map((p) => p.startAt)}::timestamptz[],
        ${chunk.map((p) => p.endAt)}::timestamptz[],
        ${chunk.map((p) => JSON.stringify(p.genres))}::text[]
      ) AS u(id, channel_id, title, description, start_at, end_at, genres_json)
      ON CONFLICT ("id") DO UPDATE SET
        "channel_id" = EXCLUDED."channel_id",
        "title" = EXCLUDED."title",
        "description" = EXCLUDED."description",
        "start_at" = EXCLUDED."start_at",
        "end_at" = EXCLUDED."end_at",
        "genres" = EXCLUDED."genres",
        "updated_at" = EXCLUDED."updated_at",
        "fetched_at" = EXCLUDED."fetched_at"
    `
  }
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
async function propagateScheduleChanges(channelId: string, byProgramId: Map<string, NormalizedProgram>) {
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

async function cancelVanishedSchedules(channelId: string, staleProgramIds: string[]): Promise<void> {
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

async function syncChannel(mirakurunId: number): Promise<number> {
  await waitForRecordingRecovery()
  const programs = await mirakcClient.listPrograms(mirakurunId)
  const channelId = String(mirakurunId)
  const now = new Date()

  const normalized: NormalizedProgram[] = programs.map((p) => ({
    id: String(p.id),
    channelId,
    title: p.name ?? '(無題)',
    description: p.description ?? null,
    startAt: new Date(p.startAt),
    endAt: new Date(p.startAt + p.duration),
    genres: extractProgramGenres(p.genres)
  }))
  const currentIds = normalized.map((p) => p.id)
  const maxIncomingEndAt = normalized.reduce<Date | null>((max, p) => (!max || p.endAt > max ? p.endAt : max), null)

  const existing = await prisma.program.aggregate({
    where: { channelId, startAt: { gte: now } },
    _count: { _all: true },
    _max: { startAt: true }
  })
  const pruneAllowed = shouldPruneEpg({
    now,
    incomingFutureCount: normalized.filter((p) => p.startAt >= now).length,
    maxIncomingEndAt,
    existingFutureCount: existing._count._all,
    existingMaxStartAt: existing._max.startAt
  })
  if (!pruneAllowed && existing._count._all > 0) {
    epgLogger.warn(
      { channelId, incoming: normalized.length, existingFuture: existing._count._all, maxIncomingEndAt },
      'partial EPG response; skipping program pruning'
    )
  }

  const staleProgramIds = await prisma.$transaction(async (tx) => {
    await upsertPrograms(tx, normalized, now)
    if (!pruneAllowed || !maxIncomingEndAt) return []
    // Horizon-bounded: only programs inside the window this response actually covers are stale.
    const stale = await tx.program.findMany({
      where: { channelId, startAt: { gte: now, lt: maxIncomingEndAt }, id: { notIn: currentIds } },
      select: { id: true }
    })
    const ids = stale.map((p) => p.id)
    if (ids.length > 0) await tx.program.deleteMany({ where: { id: { in: ids } } })
    return ids
  })

  if (normalized.length > 0 || staleProgramIds.length > 0) {
    await withRuleMatcherLock(async () => {
      if (normalized.length > 0) await propagateScheduleChanges(channelId, new Map(normalized.map((p) => [p.id, p])))
      await cancelVanishedSchedules(channelId, staleProgramIds)
    })
  }

  return normalized.length
}

let activeSyncPromise: Promise<{ upserted: number; deleted: number; failedChannels: string[] }> | null = null

export async function syncAllPrograms(): Promise<{
  upserted: number
  deleted: number
  failedChannels: string[]
}> {
  if (activeSyncPromise) return activeSyncPromise

  activeSyncPromise = (async () => {
    const services = await mirakcClient.listServices()
    const failedChannels: string[] = []
    let upserted = 0

    await withConcurrency(services, CONCURRENCY, async (service) => {
      try {
        const count = await syncChannel(service.id)
        upserted += count
      } catch (err) {
        const channelId = String(service.id)
        failedChannels.push(channelId)
        epgLogger.warn({ channelId, err }, 'failed to sync channel EPG')
      }
    })

    // Remove programs that ended more than 24 hours ago
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const { count: deleted } = await prisma.program.deleteMany({
      where: { endAt: { lt: cutoff } }
    })

    epgLogger.info({ upserted, deleted, failedChannels }, 'EPG sync complete')
    emitRecordingEvent({ type: 'epg-synced', upserted, deleted })

    return { upserted, deleted, failedChannels }
  })().finally(() => {
    activeSyncPromise = null
  })

  return activeSyncPromise
}

let _syncTimer: ReturnType<typeof setTimeout> | null = null
let _syncRunning: Promise<unknown> | null = null
let _stopped = false

export function startEpgSyncScheduler(): void {
  _stopped = false

  const scheduleNext = () => {
    if (_stopped) return
    _syncTimer = setTimeout(tick, SYNC_INTERVAL_MS)
    _syncTimer.unref?.()
  }

  const tick = async () => {
    if (_stopped) return
    _syncRunning = syncAllPrograms()
      .then(async () => {
        if (_stopped) return
        await runRuleMatcher().catch((err) => {
          epgLogger.warn({ err }, 'rule matcher run after EPG sync failed')
        })
      })
      .catch((err) => {
        epgLogger.warn({ err }, 'EPG sync failed')
      })
    await _syncRunning
    _syncRunning = null
    scheduleNext()
  }

  _syncRunning = syncAllPrograms()
    .then(async () => {
      if (_stopped) return
      await runRuleMatcher().catch((err) => {
        epgLogger.warn({ err }, 'rule matcher run after initial EPG sync failed')
      })
    })
    .catch((err) => {
      epgLogger.warn({ err }, 'initial EPG sync failed')
    })
    .finally(() => {
      _syncRunning = null
      scheduleNext()
    })

  epgLogger.info({ intervalMs: SYNC_INTERVAL_MS }, 'EPG sync scheduler started')
}

export async function stopEpgSyncScheduler(): Promise<void> {
  _stopped = true
  if (_syncTimer !== null) {
    clearTimeout(_syncTimer)
    _syncTimer = null
  }
  if (_syncRunning !== null) {
    await _syncRunning
  }
}

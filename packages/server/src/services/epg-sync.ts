import { extractProgramGenres } from '@server/lib/arib-genre'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { emitRecordingEvent } from '@server/routes/recordings'
import { mirakcClient } from '@server/services/mirakc-client'
import { resyncScheduleTimer } from '@server/services/recording-manager'
import { runRuleMatcher } from '@server/services/rule-matcher'

const SYNC_INTERVAL_MS = 15 * 60 * 1000
const CONCURRENCY = 4
const CHUNK_SIZE = 500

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

async function syncChannel(mirakurunId: number): Promise<number> {
  const programs = await mirakcClient.listPrograms(mirakurunId)
  const channelId = String(mirakurunId)
  const now = new Date()

  const normalized = programs.map((p) => {
    const startAt = new Date(p.startAt)
    const endAt = new Date(p.startAt + p.duration)
    return {
      id: String(p.id),
      channelId,
      title: p.name ?? '(無題)',
      description: p.description ?? null,
      startAt,
      endAt,
      genres: extractProgramGenres(p.genres)
    }
  })

  const currentIds = normalized.map((p) => p.id)

  await prisma.$transaction(async (tx) => {
    // Bulk upsert via PostgreSQL UNNEST (~50-100x faster than per-row Prisma upserts)
    for (let i = 0; i < normalized.length; i += CHUNK_SIZE) {
      const chunk = normalized.slice(i, i + CHUNK_SIZE)
      const ids = chunk.map((p) => p.id)
      const channelIds = chunk.map((p) => p.channelId)
      const titles = chunk.map((p) => p.title)
      const descriptions = chunk.map((p) => p.description)
      const startAts = chunk.map((p) => p.startAt)
      const endAts = chunk.map((p) => p.endAt)
      const genresJson = chunk.map((p) => JSON.stringify(p.genres))

      await tx.$executeRaw`
        INSERT INTO "programs" ("id", "channel_id", "title", "description", "start_at", "end_at", "genres", "updated_at", "fetched_at")
        SELECT
          u.id,
          u.channel_id,
          u.title,
          u.description,
          u.start_at,
          u.end_at,
          ARRAY(SELECT jsonb_array_elements_text(u.genres_json::jsonb)),
          ${now},
          ${now}
        FROM UNNEST(
          ${ids}::text[],
          ${channelIds}::text[],
          ${titles}::text[],
          ${descriptions}::text[],
          ${startAts}::timestamptz[],
          ${endAts}::timestamptz[],
          ${genresJson}::text[]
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

    // Prune stale future programs removed from this channel's EPG (e.g. cancelled broadcasts)
    if (currentIds.length > 0) {
      await tx.program.deleteMany({
        where: {
          channelId,
          startAt: { gte: now },
          id: { notIn: currentIds }
        }
      })
    }
  })

  // Propagate EPG time shifts (e.g. baseball overtime) to pending schedules on this channel
  if (normalized.length > 0) {
    const byProgramId = new Map(normalized.map((p) => [p.id, p]))
    const pendingSchedules = await prisma.recordingSchedule.findMany({
      where: {
        channelId,
        status: 'pending',
        programId: { in: currentIds }
      },
      include: {
        rule: { select: { marginStartMinutes: true, marginEndMinutes: true } }
      }
    })

    for (const sched of pendingSchedules) {
      const prog = byProgramId.get(sched.programId)
      if (!prog) continue
      const marginStartMs = (sched.rule?.marginStartMinutes ?? 0) * 60_000
      const marginEndMs = (sched.rule?.marginEndMinutes ?? 0) * 60_000
      const nextStartAt = new Date(prog.startAt.getTime() - marginStartMs)
      const nextEndAt = new Date(prog.endAt.getTime() + marginEndMs)

      if (
        nextStartAt.getTime() !== sched.startAt.getTime() ||
        nextEndAt.getTime() !== sched.endAt.getTime() ||
        prog.title !== sched.title
      ) {
        const updated = await prisma.recordingSchedule.update({
          where: { id: sched.id },
          data: {
            title: prog.title,
            startAt: nextStartAt,
            endAt: nextEndAt
          },
          select: { id: true, channelId: true, title: true, startAt: true, endAt: true, encodeProfileId: true }
        })
        resyncScheduleTimer(updated)
        emitRecordingEvent({ type: 'schedule-updated', scheduleId: updated.id, status: 'pending' })
      }
    }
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
        logger.warn({ module: 'epg-sync', channelId, err }, 'failed to sync channel EPG')
      }
    })

    // Remove programs that ended more than 24 hours ago
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const { count: deleted } = await prisma.program.deleteMany({
      where: { endAt: { lt: cutoff } }
    })

    logger.info({ module: 'epg-sync', upserted, deleted, failedChannels }, 'EPG sync complete')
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
          logger.warn({ module: 'epg-sync', err }, 'rule matcher run after EPG sync failed')
        })
      })
      .catch((err) => {
        logger.warn({ module: 'epg-sync', err }, 'EPG sync failed')
      })
    await _syncRunning
    _syncRunning = null
    scheduleNext()
  }

  _syncRunning = syncAllPrograms()
    .then(async () => {
      if (_stopped) return
      await runRuleMatcher().catch((err) => {
        logger.warn({ module: 'epg-sync', err }, 'rule matcher run after initial EPG sync failed')
      })
    })
    .catch((err) => {
      logger.warn({ module: 'epg-sync', err }, 'initial EPG sync failed')
    })
    .finally(() => {
      _syncRunning = null
      scheduleNext()
    })

  logger.info({ module: 'epg-sync', intervalMs: SYNC_INTERVAL_MS }, 'EPG sync scheduler started')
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

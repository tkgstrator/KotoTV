// EPG sync: mirakc programs -> `programs` table (bulk UNNEST upsert + horizon-bounded prune), then
// schedule propagation (epg-sync-schedules.ts). Every per-service sync goes through the shared
// single-flight + dirty-rerun mutex `syncChannelSerialized`, used by both the 15-minute full sync and
// the mirakc SSE subscriber (`syncServicePrograms`). Leader-fenced: every DB commit re-checks that the
// advisory lock is still held under the generation captured when the pass began.

import { extractProgramGenres } from '@server/lib/arib-genre'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import {
  cancelVanishedSchedules,
  type NormalizedProgram,
  propagateScheduleChanges,
  shouldPruneEpg
} from '@server/services/epg-sync-schedules'
import { mirakcClient } from '@server/services/mirakc-client'
import { emitRecordingEvent } from '@server/services/recording-events'
import { getLeaderGeneration, isLeaderLockHeld } from '@server/services/recording-lock'
import { waitForRecordingRecovery } from '@server/services/recording-manager'
import { runRuleMatcher, withRuleMatcherLock } from '@server/services/rule-matcher'

export { resolveActiveEndAt, shouldPruneEpg } from '@server/services/epg-sync-schedules'

const SYNC_INTERVAL_MS = 15 * 60 * 1000
const CONCURRENCY = 4
const CHUNK_SIZE = 500

const epgLogger = logger.child({ module: 'epg-sync' })

/** Throws unless the leader lock is still held under generation `gen` (fences stale writers). */
export function assertEpgLeader(gen: number): void {
  if (!isLeaderLockHeld() || getLeaderGeneration() !== gen) throw new Error('leader_lock_lost')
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

async function syncChannel(mirakurunId: number): Promise<number> {
  await waitForRecordingRecovery()
  const gen = getLeaderGeneration()
  assertEpgLeader(gen)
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

  assertEpgLeader(gen)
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
      assertEpgLeader(gen) // the lock wait may have outlived our leadership
      if (normalized.length > 0) await propagateScheduleChanges(channelId, new Map(normalized.map((p) => [p.id, p])))
      await cancelVanishedSchedules(channelId, staleProgramIds)
    })
  }

  return normalized.length
}

// ---------------------------------------------------------------------------
// Per-service single-flight + dirty-rerun mutex (shared by full sync and mirakc SSE sync)
// ---------------------------------------------------------------------------

const inFlightByChannel = new Map<number, Promise<number>>()
const dirtyChannels = new Set<number>()

/**
 * Serialize EPG syncs of one mirakc service (`service.id`, i.e. the Mirakurun service id). A call
 * arriving while a sync of the same service runs marks it dirty and shares the in-flight promise;
 * the runner then performs one more pass, so every caller's resolution reflects a pass that began
 * after its request. Resolves with the last pass's upserted count; rejects with the last pass's error.
 */
export function syncChannelSerialized(mirakurunId: number): Promise<number> {
  const running = inFlightByChannel.get(mirakurunId)
  if (running) {
    dirtyChannels.add(mirakurunId)
    return running
  }
  const run = (async () => {
    try {
      for (;;) {
        dirtyChannels.delete(mirakurunId)
        let outcome: { ok: true; count: number } | { ok: false; err: unknown }
        try {
          outcome = { ok: true, count: await syncChannel(mirakurunId) }
        } catch (err) {
          outcome = { ok: false, err }
        }
        if (dirtyChannels.has(mirakurunId)) continue
        if (!outcome.ok) throw outcome.err
        return outcome.count
      }
    } finally {
      inFlightByChannel.delete(mirakurunId)
      dirtyChannels.delete(mirakurunId)
    }
  })()
  inFlightByChannel.set(mirakurunId, run)
  return run
}

/**
 * Sync one service's programs (mirakc SSE `epg.programs-updated`). Does NOT emit `epg-synced` and
 * does NOT run the rule matcher: the SSE subscriber coalesces both across services.
 */
export async function syncServicePrograms(serviceId: number): Promise<{ upserted: number }> {
  return { upserted: await syncChannelSerialized(serviceId) }
}

/** Resolves once every in-flight per-service sync has settled (graceful shutdown). */
export async function waitForEpgSyncsIdle(): Promise<void> {
  while (inFlightByChannel.size > 0) {
    await Promise.allSettled([...inFlightByChannel.values()])
  }
}

let activeSyncPromise: Promise<{ upserted: number; deleted: number; failedChannels: string[] }> | null = null

export async function syncAllPrograms(): Promise<{
  upserted: number
  deleted: number
  failedChannels: string[]
}> {
  if (activeSyncPromise) return activeSyncPromise

  activeSyncPromise = (async () => {
    const gen = getLeaderGeneration()
    assertEpgLeader(gen)
    const services = await mirakcClient.listServices()
    const failedChannels: string[] = []
    let upserted = 0

    await withConcurrency(services, CONCURRENCY, async (service) => {
      try {
        const count = await syncChannelSerialized(service.id)
        upserted += count
      } catch (err) {
        const channelId = String(service.id)
        failedChannels.push(channelId)
        epgLogger.warn({ channelId, err }, 'failed to sync channel EPG')
      }
    })

    // Remove programs that ended more than 24 hours ago
    assertEpgLeader(gen)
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
  await waitForEpgSyncsIdle()
}

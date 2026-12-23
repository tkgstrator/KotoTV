// Bidirectional tuner-conflict resolution over persisted schedules (DB side of tuner-conflict.ts).
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { mirakcClient } from '@server/services/mirakc-client'
import { emitRecordingEvent } from '@server/services/recording-events'
import { cancelScheduleTimer, resyncScheduleTimer } from '@server/services/recording-manager'
import type { ConflictCandidate, ConflictResolutionResult, WebhookEventDataMap } from '@server/services/recording-types'
import { type CompiledRule, compileRule, matches, ruleScheduleWindow } from '@server/services/rule-filter'
import { selectNonConflictingSchedulesByTuner, toConflictCandidate } from '@server/services/tuner-conflict'
import { emitWebhook } from '@server/services/webhook-bus'

const rcLogger = logger.child({ module: 'schedule-conflicts' })

/** A tuner-conflict loser is only reconsidered if at least this much of its window remains. */
const MIN_REACTIVATION_REMAINING_MS = 60_000

export function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string }).code === 'P2002'
}

export function toSchedulable(row: {
  id: string
  channelId: string
  title: string
  startAt: Date
  endAt: Date
  ruleId: string | null
  encodeProfileId: string | null
}) {
  const { id, channelId, title, startAt, endAt, ruleId, encodeProfileId } = row
  return { id, channelId, title, startAt, endAt, ruleId, encodeProfileId }
}

type Revalidated = { id: string; startAt: Date; endAt: Date; candidate: ConflictCandidate }

/** Re-check `failed(tuner_conflict)` rows (program, rule filters, dedup) and refresh their windows. */
async function revalidateConflictLosers(
  channelMeta: Awaited<ReturnType<typeof mirakcClient.getChannelMuxMap>>,
  activeProgramIds: ReadonlySet<string>
): Promise<Revalidated[]> {
  const now = Date.now()
  const losers = await prisma.recordingSchedule.findMany({
    where: {
      status: 'failed',
      failureReason: 'tuner_conflict',
      endAt: { gte: new Date(now + MIN_REACTIVATION_REMAINING_MS) },
      OR: [{ isManual: true }, { rule: { enabled: true } }]
    },
    include: { rule: true },
    orderBy: [{ startAt: 'asc' }, { createdAt: 'asc' }]
  })
  if (losers.length === 0) return []
  const programs = await prisma.program.findMany({ where: { id: { in: losers.map((s) => s.programId) } } })
  const programById = new Map(programs.map((p) => [p.id, p]))
  const dedupRuleIds = [...new Set(losers.filter((s) => s.rule?.avoidDuplicates).map((s) => s.ruleId as string))]
  const held = dedupRuleIds.length
    ? await prisma.recordingSchedule.findMany({
        where: {
          ruleId: { in: dedupRuleIds },
          status: { in: ['pending', 'recording', 'completed'] },
          dedupKey: { not: null }
        },
        select: { ruleId: true, dedupKey: true }
      })
    : []
  const heldKeys = new Set(held.map((s) => `${s.ruleId}|${s.dedupKey}`))
  const compiledByRule = new Map<string, CompiledRule | null>()
  const out: Revalidated[] = []
  for (const s of losers) {
    // Another active schedule already records this program (partial unique index would reject it).
    if (activeProgramIds.has(s.programId)) continue
    let startAt = s.startAt
    let endAt = s.endAt
    if (s.rule) {
      const rule = s.rule
      const program = programById.get(s.programId)
      if (!compiledByRule.has(rule.id)) compiledByRule.set(rule.id, compileRule(rule))
      const compiled = compiledByRule.get(rule.id)
      if (!program || !compiled || !matches(program, rule, compiled)) continue
      if (rule.avoidDuplicates && s.dedupKey) {
        const key = `${rule.id}|${s.dedupKey}`
        if (heldKeys.has(key)) continue
        heldKeys.add(key)
      }
      if (!s.customTime) ({ startAt, endAt } = ruleScheduleWindow(rule, program))
      if (endAt.getTime() < now + MIN_REACTIVATION_REMAINING_MS) continue
    }
    const candidate = toConflictCandidate(
      { ...s, startAt, endAt, status: 'pending', rulePriority: s.rule?.priority ?? 0 },
      channelMeta
    )
    out.push({ id: s.id, startAt, endAt, candidate })
  }
  return out
}

/**
 * Demote lower-ranked pending schedules that no longer fit the physical tuner pool, and promote
 * revalidated `failed(tuner_conflict)` schedules into freed capacity. When mirakc's tuner
 * inventory is unavailable, nothing is changed. MUST only be called while holding the lock.
 * Newly demoted schedules are announced via the `tuner_conflict` webhook with the given `cause`.
 */
export async function resolveConflictsUnlocked(
  cause: WebhookEventDataMap['tuner_conflict']['cause'] = 'rule_matcher'
): Promise<ConflictResolutionResult> {
  const inv = await mirakcClient.getTunerInventory()
  if (!inv) {
    rcLogger.warn('tuner inventory unavailable; skipping conflict resolution (existing schedules preserved)')
    return { skipped: true, failedIds: [], reactivatedIds: [] }
  }
  const channelMeta = await mirakcClient.getChannelMuxMap()
  const active = await prisma.recordingSchedule.findMany({
    where: { status: { in: ['pending', 'recording'] }, endAt: { gt: new Date() } },
    include: { rule: { select: { priority: true } } }
  })
  const losers = await revalidateConflictLosers(channelMeta, new Set(active.map((s) => s.programId)))
  const candidates = [
    ...active.map((s) => toConflictCandidate({ ...s, rulePriority: s.rule?.priority ?? 0 }, channelMeta)),
    ...losers.map((l) => l.candidate)
  ]
  const failedSet = new Set(selectNonConflictingSchedulesByTuner(candidates, inv.tuners))

  const toDemote = active.filter((s) => s.status === 'pending' && failedSet.has(s.id)).map((s) => s.id)
  const demoted = toDemote.length
    ? await prisma.recordingSchedule.updateManyAndReturn({
        where: { id: { in: toDemote }, status: 'pending' },
        data: { status: 'failed', failureReason: 'tuner_conflict' },
        select: { id: true }
      })
    : []
  for (const { id } of demoted) {
    cancelScheduleTimer(id)
    emitRecordingEvent({ type: 'schedule-updated', scheduleId: id, status: 'failed' })
  }
  if (demoted.length > 0) {
    const activeById = new Map(active.map((s) => [s.id, s]))
    emitWebhook({
      event: 'tuner_conflict',
      data: {
        cause,
        demoted: demoted.flatMap(({ id }) => {
          const s = activeById.get(id)
          return s ? [{ scheduleId: id, channelId: s.channelId, title: s.title, startAt: s.startAt.toISOString() }] : []
        })
      }
    })
  }

  const reactivatedIds: string[] = []
  for (const l of losers) {
    if (failedSet.has(l.id)) continue
    try {
      const row = await prisma.recordingSchedule.updateManyAndReturn({
        where: { id: l.id, status: 'failed', failureReason: 'tuner_conflict' },
        data: { status: 'pending', failureReason: null, startAt: l.startAt, endAt: l.endAt }
      })
      const updated = row[0]
      if (!updated) continue
      reactivatedIds.push(l.id)
      resyncScheduleTimer(toSchedulable(updated))
      emitRecordingEvent({ type: 'schedule-updated', scheduleId: l.id, status: 'pending' })
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
    }
  }

  const failedIds = demoted.map((d) => d.id)
  if (failedIds.length > 0 || reactivatedIds.length > 0) {
    rcLogger.info(
      { failed: failedIds.length, reactivated: reactivatedIds.length, tuners: inv.tuners.length, stale: inv.stale },
      'conflict resolution applied'
    )
  }
  return { skipped: false, failedIds, reactivatedIds }
}

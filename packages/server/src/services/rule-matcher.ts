import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { buildProgramDedupKey, normalizeTitleForDedup } from '@server/lib/title-normalize'
import { emitRecordingEvent } from '@server/services/recording-events'
import { cancelScheduleTimer, resyncScheduleTimer, waitForRecordingRecovery } from '@server/services/recording-manager'
import type { ConflictResolutionResult } from '@server/services/recording-types'
import {
  buildProgramPrefilterWhere,
  type CompiledRule,
  compileRule,
  matches,
  type ProgramRow,
  type RuleRow,
  ruleScheduleWindow
} from '@server/services/rule-filter'
import { isUniqueViolation, resolveConflictsUnlocked, toSchedulable } from '@server/services/schedule-conflicts'

export {
  buildProgramPrefilterWhere,
  compileRule,
  compileSafeRuleRegex,
  matches,
  type ProgramRow,
  type RuleRow,
  ruleScheduleWindow
} from '@server/services/rule-filter'
export { resolveConflictsUnlocked } from '@server/services/schedule-conflicts'
export { selectNonConflictingSchedules } from '@server/services/tuner-conflict'

const rmLogger = logger.child({ module: 'rule-matcher' })

/** `cancelled` reasons the matcher may undo; `null` (user cancellation) is never resurrected. */
const REACTIVATABLE_CANCEL_REASONS = new Set(['rule_disabled', 'rule_narrowed', 'program_removed'])
const DEDUP_HISTORY_MS = 60 * 86_400_000

export type RuleMatcherOptions = { ruleIds?: string[]; sinceMs?: number; untilMs?: number; pruneUnmatched?: boolean }
export type RuleMatcherResult = { created: number; skipped: number; reactivated: number; pruned: number }

type ScheduleWindow = ReturnType<typeof ruleScheduleWindow>
type MatchRule = RuleRow & { id: string; encodeProfileId: string | null; createdByUserId: string | null }

// ---------------------------------------------------------------------------
// Serialization: every schedule mutation (matcher, conflicts, EPG sync, rule/recording routes)
// runs on one chain. Callers already inside the lock must use the *Unlocked variants.
// ---------------------------------------------------------------------------

let matcherChain: Promise<unknown> = Promise.resolve()

export function withRuleMatcherLock<T>(fn: () => Promise<T>): Promise<T> {
  const task = matcherChain.then(fn)
  matcherChain = task.catch(() => {})
  return task
}

export function runRuleMatcher(options?: RuleMatcherOptions): Promise<RuleMatcherResult> {
  return withRuleMatcherLock(() => runRuleMatcherUnlocked(options))
}

export function runConflictResolution(): Promise<ConflictResolutionResult> {
  return withRuleMatcherLock(() => resolveConflictsUnlocked())
}

/** Cancel the given rule's pending schedules whose program no longer matches the (narrowed) rule. */
async function pruneUnmatchedPending(rule: MatchRule, compiled: CompiledRule): Promise<number> {
  const pending = await prisma.recordingSchedule.findMany({
    where: { ruleId: rule.id, status: 'pending' },
    select: { id: true, programId: true }
  })
  if (pending.length === 0) return 0
  const programs = await prisma.program.findMany({ where: { id: { in: pending.map((s) => s.programId) } } })
  const byId = new Map(programs.map((p) => [p.id, p]))
  // Vanished programs are epg-sync's concern (program_removed); only prune programs that still exist.
  const unmatched = pending.filter((s) => {
    const program = byId.get(s.programId)
    return program !== undefined && !matches(program, rule, compiled)
  })
  if (unmatched.length === 0) return 0
  const cancelled = await prisma.recordingSchedule.updateManyAndReturn({
    where: { id: { in: unmatched.map((s) => s.id) }, status: 'pending' },
    data: { status: 'cancelled', failureReason: 'rule_narrowed' },
    select: { id: true }
  })
  for (const { id } of cancelled) {
    cancelScheduleTimer(id)
    emitRecordingEvent({ type: 'schedule-updated', scheduleId: id, status: 'cancelled' })
  }
  return cancelled.length
}

async function matchRule(
  rule: MatchRule,
  since: Date,
  until: Date,
  pruneUnmatched: boolean,
  totals: RuleMatcherResult
) {
  const compiled = compileRule(rule)
  if (!compiled) {
    rmLogger.warn({ ruleId: rule.id }, 'skipping rule with invalid/unsafe regex')
    return
  }
  if (pruneUnmatched) totals.pruned += await pruneUnmatchedPending(rule, compiled)

  const candidates = await prisma.program.findMany({
    where: buildProgramPrefilterWhere(rule, since, until),
    orderBy: { startAt: 'asc' }
  })
  const matched = candidates.filter((p) => matches(p, rule, compiled))
  if (matched.length === 0) return

  const seenDedupKeys = new Set<string>()
  const seenTitles = new Set<string>()
  const remember = (title: string, dedupKey: string | null) => {
    if (dedupKey) seenDedupKeys.add(dedupKey)
    seenTitles.add(normalizeTitleForDedup(title))
  }
  const isDuplicate = (program: ProgramRow, dedupKey: string | null) =>
    rule.avoidDuplicates &&
    dedupKey !== null &&
    (seenDedupKeys.has(dedupKey) ||
      (dedupKey.startsWith('ep:') && seenTitles.has(normalizeTitleForDedup(program.title))))

  const existing = await prisma.recordingSchedule.findMany({
    where: { ruleId: rule.id, programId: { in: matched.map((p) => p.id) } }
  })
  const existingByProgram = new Map(existing.map((s) => [s.programId, s]))
  if (rule.avoidDuplicates) {
    const history = await prisma.recordingSchedule.findMany({
      where: {
        ruleId: rule.id,
        status: { in: ['pending', 'recording', 'completed'] },
        startAt: { gte: new Date(Date.now() - DEDUP_HISTORY_MS), lte: new Date(Date.now() + DEDUP_HISTORY_MS) },
        programId: { notIn: [...existingByProgram.keys()] }
      },
      select: { title: true, dedupKey: true }
    })
    for (const s of history) remember(s.title, s.dedupKey)
  }

  const fresh: Array<{ program: ProgramRow; dedupKey: string | null }> = []
  const revivable: Array<{ program: ProgramRow; dedupKey: string | null; row: (typeof existing)[number] }> = []
  // Pass 1a: existing active rows first, so their dedup keys are known before anything is revived/created.
  for (const program of matched) {
    const dedupKey = buildProgramDedupKey(program.title, program.description)
    const row = existingByProgram.get(program.id)
    if (!row) {
      fresh.push({ program, dedupKey })
      continue
    }
    const win = ruleScheduleWindow(rule, program)
    const data = windowData(win, rule.encodeProfileId)
    if (row.status === 'cancelled') {
      revivable.push({ program, dedupKey, row })
      continue
    }
    totals.skipped++
    if (row.status !== 'failed') remember(row.title, row.dedupKey)
    if (row.customTime || !windowChanged(row, win, rule.encodeProfileId)) continue
    if (row.status === 'pending') {
      const res = await prisma.recordingSchedule.updateMany({ where: { id: row.id, status: 'pending' }, data })
      if (res.count > 0) {
        resyncScheduleTimer(toSchedulable({ ...row, ...data }))
        emitRecordingEvent({ type: 'schedule-updated', scheduleId: row.id, status: 'pending' })
      }
    } else if (row.status === 'failed' && row.failureReason === 'tuner_conflict') {
      // Keep the window fresh; whether it gets a tuner back is decided by resolveConflictsUnlocked.
      await prisma.recordingSchedule.updateMany({
        where: { id: row.id, status: 'failed', failureReason: 'tuner_conflict' },
        data
      })
    }
  }

  // Pass 1b: revive system-cancelled rows (never user cancellations) that still pass dedup.
  for (const { program, dedupKey, row } of revivable) {
    const win = ruleScheduleWindow(rule, program)
    const data = { ...windowData(win, rule.encodeProfileId), title: program.title, dedupKey }
    const reason = row.failureReason
    if (!reason || !REACTIVATABLE_CANCEL_REASONS.has(reason) || win.endAt.getTime() <= Date.now()) {
      totals.skipped++
      continue
    }
    if (isDuplicate(program, dedupKey)) {
      totals.skipped++
      continue
    }
    let revived = false
    try {
      const res = await prisma.recordingSchedule.updateMany({
        where: { id: row.id, status: 'cancelled', failureReason: reason },
        data: { ...data, status: 'pending', failureReason: null }
      })
      revived = res.count > 0
    } catch (err) {
      // Another active schedule (e.g. a manual one) already holds this program.
      if (!isUniqueViolation(err)) throw err
    }
    if (!revived) {
      totals.skipped++
      continue
    }
    remember(program.title, dedupKey)
    totals.reactivated++
    resyncScheduleTimer(toSchedulable({ ...row, ...data }))
    emitRecordingEvent({ type: 'schedule-updated', scheduleId: row.id, status: 'pending' })
  }

  // Pass 2: create newly matched schedules (self-dedup against everything remembered above).
  let ruleCreated = 0
  for (const { program, dedupKey } of fresh) {
    if (isDuplicate(program, dedupKey)) {
      totals.skipped++
      continue
    }
    const win = ruleScheduleWindow(rule, program)
    try {
      await prisma.recordingSchedule.create({
        data: {
          channelId: program.channelId,
          programId: program.id,
          title: program.title,
          isManual: false,
          dedupKey,
          ruleId: rule.id,
          createdByUserId: rule.createdByUserId,
          ...windowData(win, rule.encodeProfileId)
        }
      })
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      totals.skipped++
      continue
    }
    remember(program.title, dedupKey)
    ruleCreated++
  }
  totals.created += ruleCreated
  if (ruleCreated > 0) emitRecordingEvent({ type: 'rule-matched', ruleId: rule.id, createdCount: ruleCreated })
}

function windowData(win: ScheduleWindow, encodeProfileId: string | null) {
  return { ...win, encodeProfileId, customTime: false }
}

function windowChanged(
  row: { startAt: Date; endAt: Date; encodeProfileId: string | null; marginStartSec: number; marginEndSec: number },
  win: ScheduleWindow,
  encodeProfileId: string | null
): boolean {
  return (
    row.startAt.getTime() !== win.startAt.getTime() ||
    row.endAt.getTime() !== win.endAt.getTime() ||
    row.encodeProfileId !== encodeProfileId ||
    row.marginStartSec !== win.marginStartSec ||
    row.marginEndSec !== win.marginEndSec
  )
}

/** Rule matcher body. MUST only be called while holding `withRuleMatcherLock`. */
export async function runRuleMatcherUnlocked(options?: RuleMatcherOptions): Promise<RuleMatcherResult> {
  await waitForRecordingRecovery()
  const sinceMs = options?.sinceMs ?? Date.now()
  const untilMs = options?.untilMs ?? sinceMs + 14 * 24 * 60 * 60 * 1000
  const rules = await prisma.recordingRule.findMany({
    where: { enabled: true, ...(options?.ruleIds ? { id: { in: options.ruleIds } } : {}) },
    orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }]
  })
  const totals: RuleMatcherResult = { created: 0, skipped: 0, reactivated: 0, pruned: 0 }
  for (const rule of rules) {
    await matchRule(rule, new Date(sinceMs), new Date(untilMs), options?.pruneUnmatched === true, totals)
  }
  await resolveConflictsUnlocked()
  rmLogger.info(totals, 'rule matcher run complete')
  return totals
}

// ---------------------------------------------------------------------------
// Periodic scheduler
// ---------------------------------------------------------------------------

let _matcherTimer: ReturnType<typeof setTimeout> | null = null
let _matcherRunning: Promise<unknown> | null = null
let _matcherStopped = false

export function startRuleMatcherScheduler(): void {
  const INTERVAL_MS = 30 * 60 * 1000
  _matcherStopped = false
  const tick = async () => {
    if (_matcherStopped) return
    _matcherRunning = runRuleMatcher().catch((err) => {
      rmLogger.warn({ err }, 'scheduled rule matcher run failed')
    })
    await _matcherRunning
    _matcherRunning = null
    if (!_matcherStopped) {
      _matcherTimer = setTimeout(tick, INTERVAL_MS)
      _matcherTimer.unref?.()
    }
  }
  _matcherTimer = setTimeout(tick, INTERVAL_MS)
  _matcherTimer.unref?.()
  rmLogger.info({ intervalMs: INTERVAL_MS }, 'rule matcher scheduler started')
}

export async function stopRuleMatcherScheduler(): Promise<void> {
  _matcherStopped = true
  if (_matcherTimer !== null) {
    clearTimeout(_matcherTimer)
    _matcherTimer = null
  }
  if (_matcherRunning !== null) await _matcherRunning
}

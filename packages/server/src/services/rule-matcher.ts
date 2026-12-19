import { expandGenreFilter } from '@server/lib/arib-genre'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { getJstDayOfWeek, getJstMinutes } from '@server/lib/timezone'
import {
  buildProgramDedupKey,
  isNewProgramTitle,
  isRerunTitle,
  normalizeTitleForDedup
} from '@server/lib/title-normalize'
import { emitRecordingEvent } from '@server/routes/recordings'
import { cancelScheduleTimer } from '@server/services/recording-manager'

export type ProgramRow = {
  id: string
  channelId: string
  title: string
  description: string | null
  startAt: Date
  endAt: Date
  genres: string[]
}

export type RuleRow = {
  id: string
  enabled: boolean
  keyword: string | null
  keywordMode: string
  keywordTarget: string
  excludeKeyword: string | null
  channelIds: string[]
  genres: string[]
  dayOfWeek: number[]
  timeStartMinutes: number | null
  timeEndMinutes: number | null
  priority: number
  avoidDuplicates: boolean
  excludeReruns?: boolean
  newOnly?: boolean
  marginStartMinutes?: number
  marginEndMinutes?: number
  minDurationMinutes?: number
  encodeProfileId?: string | null
}

// ---------------------------------------------------------------------------
// ReDoS-safe regex validation & compilation
// ---------------------------------------------------------------------------

const NESTED_QUANTIFIER_RE = /\([^)]*[+*?][^)]*\)[+*?{]|\([^)]*\|[^)]*\)[+*?{]/
const MAX_REGEX_LENGTH = 200

/**
 * Compile and validate a user-supplied regex keyword, rejecting syntactically
 * invalid patterns and common catastrophic backtracking (ReDoS) shapes.
 */
export function compileSafeRuleRegex(pattern: string): RegExp | null {
  if (pattern.length > MAX_REGEX_LENGTH) return null
  if (NESTED_QUANTIFIER_RE.test(pattern)) return null
  try {
    return new RegExp(pattern, 'i')
  } catch {
    return null
  }
}

export function matches(
  program: ProgramRow,
  rule: RuleRow,
  compiled?: { regex?: RegExp | null | undefined; expandedGenres?: Set<string> | undefined }
): boolean {
  if (!rule.enabled) return false

  // Channel filter
  if (rule.channelIds.length > 0 && !rule.channelIds.includes(program.channelId)) {
    return false
  }

  // Minimum duration filter
  if (rule.minDurationMinutes && rule.minDurationMinutes > 0) {
    const durationMin = (program.endAt.getTime() - program.startAt.getTime()) / 60_000
    if (durationMin < rule.minDurationMinutes) return false
  }

  // Exclude reruns / new-only filters
  if (rule.excludeReruns && isRerunTitle(program.title)) {
    return false
  }
  if (rule.newOnly && !isNewProgramTitle(program.title)) {
    return false
  }

  // Day of week filter (JST)
  if (rule.dayOfWeek.length > 0) {
    const dow = getJstDayOfWeek(program.startAt)
    if (!rule.dayOfWeek.includes(dow)) return false
  }

  // Time window filter (JST)
  if (rule.timeStartMinutes !== null && rule.timeEndMinutes !== null) {
    const mins = getJstMinutes(program.startAt)
    const s = rule.timeStartMinutes
    const e = rule.timeEndMinutes
    const inRange = s <= e ? mins >= s && mins <= e : mins >= s || mins <= e
    if (!inRange) return false
  }

  // Genre filter (supports ARIB numeric lv1 codes, major labels, and sub-labels)
  if (rule.genres.length > 0) {
    const allowed = compiled?.expandedGenres ?? new Set(expandGenreFilter(rule.genres))
    const hasMatch = program.genres.some((g) => allowed.has(g))
    if (!hasMatch) return false
  }

  // Exclude keyword (applied to title)
  if (rule.excludeKeyword) {
    const target = program.title.toLowerCase()
    if (target.includes(rule.excludeKeyword.toLowerCase())) return false
  }

  // Keyword match
  if (rule.keyword) {
    const searchIn =
      rule.keywordTarget === 'title_description' ? `${program.title} ${program.description ?? ''}` : program.title

    if (rule.keywordMode === 'regex') {
      const re = compiled && 'regex' in compiled ? compiled.regex : compileSafeRuleRegex(rule.keyword)
      if (!re?.test(searchIn)) return false
    } else {
      if (!searchIn.toLowerCase().includes(rule.keyword.toLowerCase())) return false
    }
  }

  return true
}

/**
 * Build a Prisma `where` prefilter for candidate programs matching a rule.
 * Correctly handles `title_description` via OR and expands ARIB genre codes/majors.
 */
export function buildProgramPrefilterWhere(rule: RuleRow, since: Date, until: Date) {
  const expandedGenres = rule.genres.length > 0 ? expandGenreFilter(rule.genres) : []

  const keywordClause =
    rule.keywordMode === 'literal' && rule.keyword
      ? rule.keywordTarget === 'title_description'
        ? {
            OR: [
              { title: { contains: rule.keyword, mode: 'insensitive' as const } },
              { description: { contains: rule.keyword, mode: 'insensitive' as const } }
            ]
          }
        : { title: { contains: rule.keyword, mode: 'insensitive' as const } }
      : {}

  return {
    startAt: { lt: until },
    endAt: { gt: since },
    ...(rule.channelIds.length > 0 ? { channelId: { in: rule.channelIds } } : {}),
    ...(expandedGenres.length > 0 ? { genres: { hasSome: expandedGenres } } : {}),
    ...keywordClause
  }
}

// ---------------------------------------------------------------------------
// Sweep-line greedy tuner conflict resolver
// ---------------------------------------------------------------------------

export function selectNonConflictingSchedules(
  items: Array<{ id: string; startAt: Date; endAt: Date; priority: number; isManual: boolean }>,
  tunerCount: number
): string[] {
  if (tunerCount <= 0) return items.map((s) => s.id)

  // Order highest priority first: manual schedules always outrank rule schedules.
  const ordered = [...items].sort((a, b) => {
    if (a.isManual !== b.isManual) return a.isManual ? -1 : 1
    if (a.priority !== b.priority) return b.priority - a.priority
    const startDiff = a.startAt.getTime() - b.startAt.getTime()
    if (startDiff !== 0) return startDiff
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })

  const accepted: Array<{ startMs: number; endMs: number }> = []
  const failedIds: string[] = []

  for (const cand of ordered) {
    const candStart = cand.startAt.getTime()
    const candEnd = cand.endAt.getTime()

    // Collect sweep events for all accepted intervals overlapping [candStart, candEnd)
    const events: Array<{ t: number; delta: number }> = []
    for (const acc of accepted) {
      if (acc.startMs < candEnd && acc.endMs > candStart) {
        events.push({ t: Math.max(acc.startMs, candStart), delta: 1 })
        events.push({ t: Math.min(acc.endMs, candEnd), delta: -1 })
      }
    }
    // End (-1) before start (+1) at equal timestamps (half-open intervals [start, end))
    events.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta))

    let concurrent = 0
    let peak = 0
    for (const ev of events) {
      concurrent += ev.delta
      if (concurrent > peak) peak = concurrent
    }

    if (peak + 1 > tunerCount) {
      failedIds.push(cand.id)
    } else {
      accepted.push({ startMs: candStart, endMs: candEnd })
    }
  }

  return failedIds
}

async function resolveConflicts(): Promise<void> {
  const tunerCount = await import('@server/services/mirakc-client').then((m) => m.mirakcClient.getAvailableTunerCount())

  const pending = await prisma.recordingSchedule.findMany({
    where: { status: 'pending' },
    orderBy: { startAt: 'asc' },
    include: {
      rule: { select: { priority: true } }
    }
  })

  const toFail = selectNonConflictingSchedules(
    pending.map((s) => ({
      id: s.id,
      startAt: s.startAt,
      endAt: s.endAt,
      isManual: s.isManual,
      priority: s.isManual ? Number.MAX_SAFE_INTEGER : (s.rule?.priority ?? 0)
    })),
    tunerCount
  )

  if (toFail.length > 0) {
    await prisma.recordingSchedule.updateMany({
      where: { id: { in: toFail }, status: 'pending' },
      data: { status: 'failed', failureReason: 'tuner_conflict' }
    })
    for (const id of toFail) {
      cancelScheduleTimer(id)
      emitRecordingEvent({ type: 'schedule-updated', scheduleId: id, status: 'failed' })
    }
    logger.info(
      { module: 'rule-matcher', failedCount: toFail.length, tunerCount },
      'conflict resolution: marked schedules as failed'
    )
  }
}

// ---------------------------------------------------------------------------
// Serialized rule-matcher execution
// ---------------------------------------------------------------------------

let matcherChain: Promise<unknown> = Promise.resolve()

export function runRuleMatcher(options?: {
  ruleIds?: string[]
  sinceMs?: number
  untilMs?: number
}): Promise<{ created: number; skipped: number }> {
  const task = matcherChain.then(() => runRuleMatcherInternal(options))
  matcherChain = task.catch(() => {})
  return task
}

async function runRuleMatcherInternal(options?: {
  ruleIds?: string[]
  sinceMs?: number
  untilMs?: number
}): Promise<{ created: number; skipped: number }> {
  const sinceMs = options?.sinceMs ?? Date.now()
  const untilMs = options?.untilMs ?? sinceMs + 14 * 24 * 60 * 60 * 1000

  const since = new Date(sinceMs)
  const until = new Date(untilMs)

  const rules = await prisma.recordingRule.findMany({
    where: {
      enabled: true,
      ...(options?.ruleIds ? { id: { in: options.ruleIds } } : {})
    },
    orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }]
  })

  let totalCreated = 0
  let totalSkipped = 0

  for (const rule of rules) {
    const compiledRegex = rule.keywordMode === 'regex' && rule.keyword ? compileSafeRuleRegex(rule.keyword) : undefined
    if (rule.keywordMode === 'regex' && rule.keyword && !compiledRegex) {
      logger.warn({ module: 'rule-matcher', ruleId: rule.id }, 'skipping rule with invalid/unsafe regex')
      continue
    }

    const expandedGenres = rule.genres.length > 0 ? new Set(expandGenreFilter(rule.genres)) : undefined
    const candidates = await prisma.program.findMany({
      where: buildProgramPrefilterWhere(rule, since, until),
      orderBy: { startAt: 'asc' }
    })

    const matched = candidates.filter((p) => matches(p, rule, { regex: compiledRegex, expandedGenres }))

    // Single bulk fetch per rule for deduplication (eliminates N+1 query inside loop)
    const seenDedupKeys = new Set<string>()
    const seenNormalizedTitles = new Set<string>()
    if (rule.avoidDuplicates && matched.length > 0) {
      const windowStart = new Date(Date.now() - 60 * 86_400_000)
      const windowEnd = new Date(Date.now() + 60 * 86_400_000)
      const existing = await prisma.recordingSchedule.findMany({
        where: {
          ruleId: rule.id,
          status: { in: ['pending', 'recording', 'completed'] },
          startAt: { gte: windowStart, lte: windowEnd }
        },
        select: { title: true, dedupKey: true }
      })
      for (const s of existing) {
        if (s.dedupKey) seenDedupKeys.add(s.dedupKey)
        seenNormalizedTitles.add(normalizeTitleForDedup(s.title))
      }
    }

    let ruleCreated = 0
    const marginStartMs = (rule.marginStartMinutes ?? 0) * 60_000
    const marginEndMs = (rule.marginEndMinutes ?? 0) * 60_000

    for (const program of matched) {
      const dedupKey = buildProgramDedupKey(program.title, program.description)

      if (rule.avoidDuplicates && dedupKey !== null) {
        const isDuplicate =
          seenDedupKeys.has(dedupKey) ||
          (dedupKey.startsWith('ep:') && seenNormalizedTitles.has(normalizeTitleForDedup(program.title)))
        if (isDuplicate) {
          totalSkipped++
          continue
        }
      }

      const startAt = new Date(program.startAt.getTime() - marginStartMs)
      const endAt = new Date(program.endAt.getTime() + marginEndMs)

      try {
        await prisma.recordingSchedule.create({
          data: {
            channelId: program.channelId,
            programId: program.id,
            title: program.title,
            startAt,
            endAt,
            isManual: false,
            dedupKey,
            ruleId: rule.id,
            encodeProfileId: rule.encodeProfileId
          }
        })
        if (dedupKey) seenDedupKeys.add(dedupKey)
        seenNormalizedTitles.add(normalizeTitleForDedup(program.title))
        ruleCreated++
        totalCreated++
      } catch (err) {
        const e = err as { code?: string }
        if (e.code === 'P2002') {
          totalSkipped++
        } else {
          throw err
        }
      }
    }

    if (ruleCreated > 0) {
      emitRecordingEvent({ type: 'rule-matched', ruleId: rule.id, createdCount: ruleCreated })
    }
  }

  await resolveConflicts()

  logger.info({ module: 'rule-matcher', created: totalCreated, skipped: totalSkipped }, 'rule matcher run complete')
  return { created: totalCreated, skipped: totalSkipped }
}

let _matcherTimer: ReturnType<typeof setTimeout> | null = null
let _matcherRunning: Promise<unknown> | null = null
let _matcherStopped = false

export function startRuleMatcherScheduler(): void {
  const INTERVAL_MS = 30 * 60 * 1000
  _matcherStopped = false

  const tick = async () => {
    if (_matcherStopped) return
    _matcherRunning = runRuleMatcher().catch((err) => {
      logger.warn({ module: 'rule-matcher', err }, 'scheduled rule matcher run failed')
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
  logger.info({ module: 'rule-matcher', intervalMs: INTERVAL_MS }, 'rule matcher scheduler started')
}

export async function stopRuleMatcherScheduler(): Promise<void> {
  _matcherStopped = true
  if (_matcherTimer !== null) {
    clearTimeout(_matcherTimer)
    _matcherTimer = null
  }
  if (_matcherRunning !== null) {
    await _matcherRunning
  }
}

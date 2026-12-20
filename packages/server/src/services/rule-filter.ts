// Pure rule-matching helpers (no DB / network): program filters, ReDoS-safe regex, Prisma prefilter.
import { expandGenreFilter } from '@server/lib/arib-genre'
import { getJstDayOfWeek, getJstMinutes } from '@server/lib/timezone'
import { isNewProgramTitle, isRerunTitle } from '@server/lib/title-normalize'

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

export type CompiledRule = { regex?: RegExp | null | undefined; expandedGenres?: Set<string> | undefined }

/** Pre-compile a rule's regex / genre expansion. Returns null when the regex is invalid or unsafe. */
export function compileRule(rule: Pick<RuleRow, 'keyword' | 'keywordMode' | 'genres'>): CompiledRule | null {
  const regex = rule.keywordMode === 'regex' && rule.keyword ? compileSafeRuleRegex(rule.keyword) : undefined
  if (rule.keywordMode === 'regex' && rule.keyword && !regex) return null
  return { regex, expandedGenres: rule.genres.length > 0 ? new Set(expandGenreFilter(rule.genres)) : undefined }
}

/** Recording window for a rule-created schedule: program times widened by the rule's margins. */
export function ruleScheduleWindow(
  rule: { marginStartMinutes?: number; marginEndMinutes?: number },
  program: { startAt: Date; endAt: Date }
): { startAt: Date; endAt: Date; marginStartSec: number; marginEndSec: number } {
  const marginStartSec = (rule.marginStartMinutes ?? 0) * 60
  const marginEndSec = (rule.marginEndMinutes ?? 0) * 60
  return {
    startAt: new Date(program.startAt.getTime() - marginStartSec * 1000),
    endAt: new Date(program.endAt.getTime() + marginEndSec * 1000),
    marginStartSec,
    marginEndSec
  }
}

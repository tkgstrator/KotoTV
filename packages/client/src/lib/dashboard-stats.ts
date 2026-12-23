/**
 * Pure derivation helpers for the admin dashboard (`/`). Kept free of React
 * and network code so they can be unit-tested with `bun:test`.
 */
import type { HealthResponse } from '@server/schemas/health.dto'
import type { Recording, RecordingSchedule } from '@server/schemas/recording.dto'
import { hasQualityWarning } from '@/components/recording/recording-badges'
import type { EncodeJob } from '@/types/encode-profile'
import type { RecordingRule } from '@/types/recording-rule'

export type OverallHealth = 'ok' | 'warn' | 'err'

export const DASHBOARD_LIST_LIMIT = 6

/** Worst status across every subsystem; `null` when health is unavailable (member / loading). */
export function computeOverallHealth(health: HealthResponse | undefined): OverallHealth | null {
  if (!health) return null
  const statuses = [health.mirakc, health.postgres, health.ffmpeg, health.tuners, health.disk].map((s) => s.status)
  if (statuses.includes('err')) return 'err'
  if (statuses.includes('warn')) return 'warn'
  return 'ok'
}

/** Used share of the recordings volume as an integer percentage (0–100). */
export function computeDiskUsagePct(breakdown: { free: number; total: number }): number {
  if (breakdown.total <= 0) return 0
  const used = Math.max(0, breakdown.total - Math.max(0, breakdown.free))
  return Math.min(100, Math.round((used / breakdown.total) * 100))
}

export interface TunerSummary {
  free: number
  busy: number
  total: number
  types: string[]
}

export function computeTunerSummary(devices: readonly { isFree: boolean; types: readonly string[] }[]): TunerSummary {
  const types = new Set<string>()
  let free = 0
  for (const d of devices) {
    if (d.isFree) free += 1
    for (const t of d.types) types.add(t)
  }
  return { free, busy: devices.length - free, total: devices.length, types: [...types] }
}

function time(iso: string): number {
  return new Date(iso).getTime()
}

export interface DashboardInput {
  recordings: readonly Recording[]
  schedules: readonly RecordingSchedule[]
  encodeJobs: readonly EncodeJob[]
  rules: readonly RecordingRule[]
  /** Injected for deterministic tests. */
  now?: number
}

export interface DashboardData {
  activeRecordings: Recording[]
  recentRecordings: Recording[]
  completedRecordingCount: number
  warningRecordingCount: number
  upcomingSchedules: RecordingSchedule[]
  pendingScheduleCount: number
  failedScheduleCount: number
  activeEncodeJobs: EncodeJob[]
  enabledRuleCount: number
  totalRuleCount: number
}

export function deriveDashboardData({
  recordings,
  schedules,
  encodeJobs,
  rules,
  now = Date.now()
}: DashboardInput): DashboardData {
  const activeRecordings = recordings
    .filter((r) => r.status === 'recording')
    .sort((a, b) => time(a.startedAt) - time(b.startedAt))

  const finished = recordings.filter((r) => r.status !== 'recording')
  const recentRecordings = [...finished]
    .sort((a, b) => time(b.endedAt ?? b.startedAt) - time(a.endedAt ?? a.startedAt))
    .slice(0, DASHBOARD_LIST_LIMIT)

  const pending = schedules.filter((s) => s.status === 'pending' && time(s.endAt) > now)
  const upcomingSchedules = [...pending]
    .sort((a, b) => time(a.startAt) - time(b.startAt))
    .slice(0, DASHBOARD_LIST_LIMIT)

  const activeEncodeJobs = encodeJobs
    .filter((j) => j.status === 'running' || j.status === 'pending')
    // Running first, then FIFO by creation time.
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'running' ? -1 : 1
      return time(a.createdAt) - time(b.createdAt)
    })

  return {
    activeRecordings,
    recentRecordings,
    completedRecordingCount: recordings.filter((r) => r.status === 'completed').length,
    warningRecordingCount: finished.filter(hasQualityWarning).length,
    upcomingSchedules,
    pendingScheduleCount: pending.length,
    failedScheduleCount: schedules.filter((s) => s.status === 'failed').length,
    activeEncodeJobs,
    enabledRuleCount: rules.filter((r) => r.enabled).length,
    totalRuleCount: rules.length
  }
}

/** Progress (0–1) of an in-flight recording against its schedule window. */
export function recordingProgress(startedAt: string, endAt: string | undefined, now = Date.now()): number | null {
  if (!endAt) return null
  const start = time(startedAt)
  const span = time(endAt) - start
  if (!(span > 0)) return null
  return Math.min(1, Math.max(0, (now - start) / span))
}

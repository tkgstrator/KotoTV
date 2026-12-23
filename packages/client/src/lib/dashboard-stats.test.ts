import { describe, expect, test } from 'bun:test'
import type { HealthResponse } from '@server/schemas/health.dto'
import type { Recording, RecordingSchedule } from '@server/schemas/recording.dto'
import {
  computeDiskUsagePct,
  computeOverallHealth,
  computeTunerSummary,
  DASHBOARD_LIST_LIMIT,
  deriveDashboardData,
  recordingProgress
} from '@/lib/dashboard-stats'
import type { EncodeJob } from '@/types/encode-profile'
import type { RecordingRule } from '@/types/recording-rule'

const NOW = Date.parse('2026-12-21T12:00:00.000Z')
const iso = (offsetMin: number) => new Date(NOW + offsetMin * 60_000).toISOString()

function health(overrides: Partial<Record<'mirakc' | 'postgres' | 'ffmpeg' | 'tuners' | 'disk', string>> = {}) {
  const sub = (key: keyof typeof overrides) => ({ status: overrides[key] ?? 'ok', detail: '' })
  return {
    mirakc: { ...sub('mirakc'), version: null },
    postgres: { ...sub('postgres'), version: null },
    ffmpeg: sub('ffmpeg'),
    tuners: { ...sub('tuners'), devices: [] },
    disk: { ...sub('disk'), breakdown: { recordings: 0, hlsTmpfs: 0, free: 0, total: 0 } },
    runtime: { name: 'bun', version: '1.2.0' }
  } as HealthResponse
}

function rec(id: string, over: Partial<Recording> = {}): Recording {
  return {
    id,
    scheduleId: id,
    channelId: '1',
    title: id,
    startedAt: iso(-120),
    endedAt: iso(-60),
    filePath: null,
    sizeBytes: null,
    durationSec: null,
    thumbnailUrl: null,
    status: 'completed',
    protected: false,
    isPartial: false,
    warningReason: null,
    createdAt: iso(-120),
    updatedAt: iso(-60),
    dropCount: 0,
    errorCount: 0,
    scrambleCount: 0,
    ...over
  }
}

function sched(id: string, over: Partial<RecordingSchedule> = {}): RecordingSchedule {
  return {
    id,
    channelId: '1',
    programId: id,
    title: id,
    startAt: iso(60),
    endAt: iso(90),
    status: 'pending',
    ruleId: null,
    encodeProfileId: null,
    failureReason: null,
    createdAt: iso(-10),
    updatedAt: iso(-10),
    ...over
  }
}

const job = (id: string, status: EncodeJob['status'], createdMin: number) =>
  ({ id, status, createdAt: iso(createdMin) }) as EncodeJob
const rule = (id: string, enabled: boolean) => ({ id, enabled }) as RecordingRule

describe('computeOverallHealth', () => {
  test('returns null without data', () => {
    expect(computeOverallHealth(undefined)).toBeNull()
  })
  test('picks the worst subsystem status', () => {
    expect(computeOverallHealth(health())).toBe('ok')
    expect(computeOverallHealth(health({ disk: 'warn' }))).toBe('warn')
    expect(computeOverallHealth(health({ disk: 'warn', postgres: 'err' }))).toBe('err')
  })
})

describe('computeDiskUsagePct', () => {
  test('rounds used share and guards zero / negative totals', () => {
    expect(computeDiskUsagePct({ free: 250, total: 1000 })).toBe(75)
    expect(computeDiskUsagePct({ free: 0, total: 0 })).toBe(0)
    expect(computeDiskUsagePct({ free: 2000, total: 1000 })).toBe(0)
    expect(computeDiskUsagePct({ free: -5, total: 1000 })).toBe(100)
  })
})

describe('computeTunerSummary', () => {
  test('counts free / busy tuners and unique broadcast types', () => {
    const summary = computeTunerSummary([
      { isFree: true, types: ['GR'] },
      { isFree: false, types: ['GR', 'BS'] },
      { isFree: true, types: ['BS', 'CS'] }
    ])
    expect(summary).toEqual({ free: 2, busy: 1, total: 3, types: ['GR', 'BS', 'CS'] })
  })
})

describe('deriveDashboardData', () => {
  test('splits active / recent recordings with sorting and cap', () => {
    const finished = Array.from({ length: 8 }, (_, i) => rec(`r${i}`, { endedAt: iso(-i * 10) }))
    const active = [
      rec('a2', { status: 'recording', startedAt: iso(-5) }),
      rec('a1', { status: 'recording', startedAt: iso(-30) })
    ]
    const data = deriveDashboardData({
      recordings: [...finished, ...active],
      schedules: [],
      encodeJobs: [],
      rules: [],
      now: NOW
    })
    expect(data.activeRecordings.map((r) => r.id)).toEqual(['a1', 'a2'])
    expect(data.recentRecordings).toHaveLength(DASHBOARD_LIST_LIMIT)
    expect(data.recentRecordings[0]?.id).toBe('r0')
    expect(data.completedRecordingCount).toBe(8)
  })

  test('counts quality warnings on finished recordings only', () => {
    const data = deriveDashboardData({
      recordings: [
        rec('drop', { dropCount: 3 }),
        rec('partial', { isPartial: true }),
        rec('reason', { status: 'failed', warningReason: 'tuner lost' }),
        rec('clean'),
        rec('live', { status: 'recording', dropCount: 9 })
      ],
      schedules: [],
      encodeJobs: [],
      rules: [],
      now: NOW
    })
    expect(data.warningRecordingCount).toBe(3)
  })

  test('counts scramble-only and reason-only recordings with the shared badge predicate', () => {
    const data = deriveDashboardData({
      recordings: [
        rec('scramble', { scrambleCount: 2 }),
        rec('reason', { warningReason: 'signal weak' }),
        rec('error', { errorCount: 1 }),
        rec('clean')
      ],
      schedules: [],
      encodeJobs: [],
      rules: [],
      now: NOW
    })
    expect(data.warningRecordingCount).toBe(3)
  })

  test('keeps upcoming pending schedules sorted, capped, and counts failures', () => {
    const pending = Array.from({ length: 9 }, (_, i) => sched(`s${i}`, { startAt: iso(100 - i), endAt: iso(200) }))
    const data = deriveDashboardData({
      recordings: [],
      schedules: [
        ...pending,
        sched('past', { startAt: iso(-90), endAt: iso(-30) }),
        sched('fail1', { status: 'failed' }),
        sched('fail2', { status: 'failed' }),
        sched('done', { status: 'completed' })
      ],
      encodeJobs: [],
      rules: [],
      now: NOW
    })
    expect(data.pendingScheduleCount).toBe(9)
    expect(data.upcomingSchedules).toHaveLength(DASHBOARD_LIST_LIMIT)
    expect(data.upcomingSchedules[0]?.id).toBe('s8')
    expect(data.failedScheduleCount).toBe(2)
  })

  test('orders active encode jobs running-first then FIFO, and counts rules', () => {
    const data = deriveDashboardData({
      recordings: [],
      schedules: [],
      encodeJobs: [
        job('p2', 'pending', -1),
        job('done', 'completed', -50),
        job('p1', 'pending', -5),
        job('run', 'running', 0)
      ],
      rules: [rule('a', true), rule('b', false), rule('c', true)],
      now: NOW
    })
    expect(data.activeEncodeJobs.map((j) => j.id)).toEqual(['run', 'p1', 'p2'])
    expect(data.enabledRuleCount).toBe(2)
    expect(data.totalRuleCount).toBe(3)
  })
})

describe('recordingProgress', () => {
  test('clamps to 0..1 and returns null for unknown windows', () => {
    expect(recordingProgress(iso(-30), iso(30), NOW)).toBeCloseTo(0.5)
    expect(recordingProgress(iso(-90), iso(-30), NOW)).toBe(1)
    expect(recordingProgress(iso(10), iso(30), NOW)).toBe(0)
    expect(recordingProgress(iso(0), undefined, NOW)).toBeNull()
    expect(recordingProgress(iso(0), iso(0), NOW)).toBeNull()
  })
})

import { describe, expect, test } from 'bun:test'
import { hasQualityWarning } from '@/components/recording/recording-badges'
import { authScope, encodeJobsQueryKey, mergeEncodeJobs } from '@/hooks/use-encode-jobs'
import { encodeEventNeedsRefetch, fetchAllRecordings } from '@/hooks/use-recordings'
import { buildEncodeRequest } from '@/lib/encode-profile-options'
import type { EncodeJob } from '@/types/encode-profile'

describe('buildEncodeRequest', () => {
  const base = { profilesPending: false, profilesError: false, timing: 'idle' as const, deleteOriginal: false }

  test('always sends an explicit profile, timing and deleteOriginal', () => {
    expect(buildEncodeRequest({ ...base, selected: { id: 'p1' } })).toEqual({
      profileId: 'p1',
      timing: 'idle',
      deleteOriginal: false
    })
  })

  test('blocks submission while loading, after a failure, or without a selection', () => {
    expect(buildEncodeRequest({ ...base, profilesPending: true, selected: { id: 'p1' } })).toBeNull()
    expect(buildEncodeRequest({ ...base, profilesError: true, selected: { id: 'p1' } })).toBeNull()
    expect(buildEncodeRequest({ ...base, selected: null })).toBeNull()
  })
})

describe('encode job helpers', () => {
  const job = (id: string, status: EncodeJob['status'], updatedAt: string) => ({ id, status, updatedAt }) as EncodeJob

  test('query keys are scoped by account', () => {
    expect(authScope(undefined)).toBe('anon')
    expect(authScope({ authenticated: false, user: null })).toBe('anon')
    expect(authScope({ authenticated: true, user: { id: 'u1' } })).toBe('u1')
    expect(encodeJobsQueryKey('u1', {})).not.toEqual(encodeJobsQueryKey('u2', {}))
    expect(encodeJobsQueryKey('u1', {})[0]).toBe('encode-jobs')
  })

  test('active jobs are kept even when the recent window omits them', () => {
    const active = [job('a', 'running', '2026-01-02T00:00:00.000Z')]
    const recent = Array.from({ length: 3 }, (_, i) => job(`c${i}`, 'completed', '2026-01-03T00:00:00.000Z'))
    const merged = mergeEncodeJobs(active, recent)
    expect(merged.map((j) => j.id).sort()).toEqual(['a', 'c0', 'c1', 'c2'])
  })

  test('duplicates keep the most recently updated copy', () => {
    const merged = mergeEncodeJobs(
      [job('a', 'running', '2026-01-02T00:00:00.000Z')],
      [job('a', 'completed', '2026-01-02T00:05:00.000Z')]
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]?.status).toBe('completed')
  })

  test('only unknown or terminal jobs need a refetch', () => {
    expect(encodeEventNeedsRefetch({ status: 'running' }, true)).toBe(false)
    expect(encodeEventNeedsRefetch({ status: 'running' }, false)).toBe(true)
    expect(encodeEventNeedsRefetch({ status: 'completed' }, true)).toBe(true)
  })
})

describe('fetchAllRecordings', () => {
  type Page = Awaited<Parameters<typeof fetchAllRecordings>[0] extends (...a: never[]) => infer R ? R : never>
  const sched = (id: string) => ({ id }) as Page['schedules'][number]
  const rec = (id: string) => ({ id }) as Page['recordings'][number]

  test('keeps paging until both lists are short and returns later schedules', async () => {
    const offsets: number[] = []
    const result = await fetchAllRecordings(
      async (offset) => {
        offsets.push(offset)
        if (offset === 0) return { schedules: [sched('s1'), sched('s2')], recordings: [rec('r1'), rec('r2')] }
        if (offset === 2) return { schedules: [], recordings: [rec('r3'), rec('r4')] }
        return { schedules: [sched('s3')], recordings: [] }
      },
      { limit: 2 }
    )
    expect(offsets).toEqual([0, 2, 4])
    expect(result.schedules.map((s) => s.id)).toEqual(['s1', 's2', 's3'])
    expect(result.recordings.map((r) => r.id)).toEqual(['r1', 'r2', 'r3', 'r4'])
  })

  test('stops after a single short page', async () => {
    let calls = 0
    await fetchAllRecordings(
      async () => {
        calls += 1
        return { schedules: [sched('s1')], recordings: [] }
      },
      { limit: 2 }
    )
    expect(calls).toBe(1)
  })

  test('deduplicates rows that shift between pages', async () => {
    const result = await fetchAllRecordings(
      async (offset) =>
        offset === 0
          ? { schedules: [sched('s1'), sched('s2')], recordings: [rec('r1'), rec('r2')] }
          : { schedules: [sched('s2')], recordings: [rec('r2')] },
      { limit: 2 }
    )
    expect(result.schedules.map((s) => s.id)).toEqual(['s1', 's2'])
    expect(result.recordings.map((r) => r.id)).toEqual(['r1', 'r2'])
  })

  test('is capped by maxPages when the server never returns a short page', async () => {
    let calls = 0
    await fetchAllRecordings(
      async (offset) => {
        calls += 1
        return { schedules: [sched(`s${offset}`)], recordings: [] }
      },
      { limit: 1, maxPages: 5 }
    )
    expect(calls).toBe(5)
  })
})

describe('hasQualityWarning', () => {
  const clean = { dropCount: 0, errorCount: 0, scrambleCount: 0, isPartial: false, warningReason: null }
  test('flags scramble-only, partial and warningReason recordings', () => {
    expect(hasQualityWarning(clean)).toBe(false)
    expect(hasQualityWarning({ ...clean, scrambleCount: 1 })).toBe(true)
    expect(hasQualityWarning({ ...clean, isPartial: true })).toBe(true)
    expect(hasQualityWarning({ ...clean, warningReason: 'x' })).toBe(true)
  })
})

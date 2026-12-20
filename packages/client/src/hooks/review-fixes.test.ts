import { describe, expect, test } from 'bun:test'
import type { RecordingHistoryItem } from '@server/schemas/recording.dto'
import { authScope, encodeJobsQueryKey, mergeEncodeJobs } from '@/hooks/use-encode-jobs'
import { resumableHistoryItems } from '@/hooks/use-recording-playback'
import { encodeEventNeedsRefetch } from '@/hooks/use-recordings'
import { stateForKey, streamRequestKey } from '@/hooks/use-stream'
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

describe('streamRequestKey / stateForKey', () => {
  const src = { type: 'recording' as const, recordingId: 'r1' }

  test('audio selection and retry generation change the request identity', () => {
    const k0 = streamRequestKey(src)
    expect(streamRequestKey({ ...src, audioTrackIndex: 1 })).not.toBe(k0)
    expect(streamRequestKey({ ...src, dualMonoMode: 'main' })).not.toBe(k0)
    expect(streamRequestKey(src, 1)).not.toBe(k0)
    expect(streamRequestKey({ ...src, recordingId: 'r2' })).not.toBe(k0)
    expect(streamRequestKey({ ...src, audioTrackIndex: 0, dualMonoMode: 'both' })).toBe(k0)
  })

  test('a ready state for an old key is hidden synchronously', () => {
    const ready = { status: 'ready' as const, key: 'old', sessionId: 's', playlistUrl: '/p.m3u8' }
    expect(stateForKey(ready, 'old')).toBe(ready)
    expect(stateForKey(ready, 'new')).toEqual({ status: 'starting', key: 'new' })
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

describe('resumableHistoryItems', () => {
  const item = (
    positionSec: number,
    opts: { completed?: boolean; status?: string; durationSec?: number | null } = {}
  ) =>
    ({
      playback: {
        positionSec,
        durationSec: opts.durationSec === undefined ? 1800 : opts.durationSec,
        completed: opts.completed ?? false
      },
      recording: { status: opts.status ?? 'ready', durationSec: 1800 }
    }) as unknown as RecordingHistoryItem

  test('keeps only items that actually resume', () => {
    const keep = item(600)
    const items = [
      keep,
      item(3),
      item(1795),
      item(600, { completed: true }),
      item(600, { status: 'failed' }),
      item(1795, { durationSec: null })
    ]
    expect(resumableHistoryItems(items)).toEqual([keep])
  })
})

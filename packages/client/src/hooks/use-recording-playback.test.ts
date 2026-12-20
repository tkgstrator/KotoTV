import { describe, expect, test } from 'bun:test'
import {
  buildPlaybackPatchBody,
  effectiveVideoDuration,
  playbackProgressRatio,
  resolveResumeTarget,
  seekableEnd
} from '@/hooks/use-recording-playback'

const ranges = (...ends: number[]) => ({ length: ends.length, end: (i: number) => ends[i] ?? Number.NaN })

describe('resolveResumeTarget', () => {
  test('returns null without playback or when completed', () => {
    expect(resolveResumeTarget(null)).toBeNull()
    expect(resolveResumeTarget(undefined)).toBeNull()
    expect(resolveResumeTarget({ positionSec: 600, durationSec: 1800, completed: true })).toBeNull()
  })

  test('ignores positions under 5 seconds', () => {
    expect(resolveResumeTarget({ positionSec: 4.9, durationSec: 1800, completed: false })).toBeNull()
    expect(resolveResumeTarget({ positionSec: 5, durationSec: 1800, completed: false })).toBe(5)
  })

  test('ignores positions within the last 10 seconds', () => {
    expect(resolveResumeTarget({ positionSec: 1790, durationSec: 1800, completed: false })).toBeNull()
    expect(resolveResumeTarget({ positionSec: 1789.9, durationSec: 1800, completed: false })).toBe(1789.9)
  })

  test('falls back to the recording duration when playback has none', () => {
    expect(resolveResumeTarget({ positionSec: 1795, durationSec: null, completed: false }, 1800)).toBeNull()
    expect(resolveResumeTarget({ positionSec: 900, durationSec: null, completed: false }, 1800)).toBe(900)
  })

  test('resumes when no duration is known at all (chase)', () => {
    expect(resolveResumeTarget({ positionSec: 120, durationSec: null, completed: false })).toBe(120)
    expect(resolveResumeTarget({ positionSec: 120, durationSec: null, completed: false }, null)).toBe(120)
  })
})

describe('playbackProgressRatio', () => {
  test('clamps to 0..1 and treats completed as 1', () => {
    expect(playbackProgressRatio({ positionSec: 900, durationSec: 1800, completed: false })).toBe(0.5)
    expect(playbackProgressRatio({ positionSec: 2000, durationSec: 1800, completed: false })).toBe(1)
    expect(playbackProgressRatio({ positionSec: 10, durationSec: null, completed: true })).toBe(1)
  })

  test('returns null when the duration is unknown', () => {
    expect(playbackProgressRatio({ positionSec: 10, durationSec: null, completed: false })).toBeNull()
    expect(playbackProgressRatio(null)).toBeNull()
  })
})

describe('buildPlaybackPatchBody', () => {
  test('chase playback always reports no duration and not completed', () => {
    const body = buildPlaybackPatchBody({ positionSec: 300, durationSec: 600, isChase: true, ended: true, nowMs: 1000 })
    expect(body).toEqual({ positionSec: 300, durationSec: null, completed: false, clientUpdatedAtMs: 1000 })
  })

  test('VOD omits completed during normal playback so the server 95% rule applies', () => {
    const body = buildPlaybackPatchBody({ positionSec: 300, durationSec: 1800, isChase: false, nowMs: 1000 })
    expect(body).toEqual({ positionSec: 300, durationSec: 1800, clientUpdatedAtMs: 1000 })
    expect('completed' in body).toBe(false)
  })

  test('VOD sends completed only on explicit end', () => {
    const body = buildPlaybackPatchBody({ positionSec: 1800, durationSec: 1800, isChase: false, ended: true, nowMs: 5 })
    expect(body.completed).toBe(true)
  })

  test('omits an unknown or invalid duration', () => {
    expect(buildPlaybackPatchBody({ positionSec: 10, durationSec: null, isChase: false, nowMs: 1 })).not.toHaveProperty(
      'durationSec'
    )
    expect(
      buildPlaybackPatchBody({ positionSec: 10, durationSec: Number.POSITIVE_INFINITY, isChase: false, nowMs: 1 })
    ).not.toHaveProperty('durationSec')
  })

  test('clamps position into the server-accepted range', () => {
    expect(buildPlaybackPatchBody({ positionSec: -3, durationSec: null, isChase: false, nowMs: 1 }).positionSec).toBe(0)
    expect(
      buildPlaybackPatchBody({ positionSec: Number.NaN, durationSec: null, isChase: false, nowMs: 1 }).positionSec
    ).toBe(0)
    expect(buildPlaybackPatchBody({ positionSec: 1e9, durationSec: null, isChase: false, nowMs: 1 }).positionSec).toBe(
      172_800
    )
  })

  test('clientUpdatedAtMs is a positive integer', () => {
    expect(
      buildPlaybackPatchBody({ positionSec: 1, durationSec: null, isChase: false, nowMs: 1234.7 }).clientUpdatedAtMs
    ).toBe(1234)
    expect(
      buildPlaybackPatchBody({ positionSec: 1, durationSec: null, isChase: false, nowMs: 0 }).clientUpdatedAtMs
    ).toBe(1)
  })
})

describe('effectiveVideoDuration', () => {
  test('prefers a finite element duration', () => {
    expect(effectiveVideoDuration(1800, ranges(1200))).toBe(1800)
  })

  test('falls back to the seekable end on open EVENT playlists', () => {
    expect(effectiveVideoDuration(Number.POSITIVE_INFINITY, ranges(30, 642.5))).toBe(642.5)
    expect(effectiveVideoDuration(Number.NaN, ranges(120))).toBe(120)
  })

  test('returns null when nothing is known yet', () => {
    expect(effectiveVideoDuration(Number.NaN, ranges())).toBeNull()
    expect(effectiveVideoDuration(0, null)).toBeNull()
    expect(seekableEnd(ranges(0))).toBeNull()
  })
})

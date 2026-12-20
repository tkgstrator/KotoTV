import { describe, expect, test } from 'bun:test'
import {
  createSyncTracker,
  isPlaybackSyncSettled,
  isValidSnapshotPosition,
  latestClientUpdatedAtMs,
  nextClientUpdatedAtMs,
  optimisticPlayback
} from '@/lib/playback-sync'

describe('nextClientUpdatedAtMs', () => {
  test('strictly increases within the same millisecond', () => {
    const store = new Map<string, number>()
    const a = nextClientUpdatedAtMs('r1', 1000, store)
    const b = nextClientUpdatedAtMs('r1', 1000, store)
    const c = nextClientUpdatedAtMs('r1', 999, store)
    expect(a).toBe(1000)
    expect(b).toBe(1001)
    expect(c).toBe(1002)
  })

  test('survives remounts because state is module-level, not per hook instance', () => {
    const id = `remount-${Math.random()}`
    // First mount flushes on teardown; the next mount flushes again within the same clock tick.
    const first = nextClientUpdatedAtMs(id, 5_000)
    const second = nextClientUpdatedAtMs(id, 5_000)
    expect(second).toBeGreaterThan(first)
    expect(latestClientUpdatedAtMs(id)).toBe(second)
  })

  test('keeps recordings independent and floors to a positive integer', () => {
    const store = new Map<string, number>()
    expect(nextClientUpdatedAtMs('a', 10.9, store)).toBe(10)
    expect(nextClientUpdatedAtMs('b', 0, store)).toBe(1)
    expect(latestClientUpdatedAtMs('a', store)).toBe(10)
  })
})

describe('createSyncTracker', () => {
  test('dedupes positions within the minimum delta', () => {
    const t = createSyncTracker()
    expect(t.needsFlush(100)).toBe(true)
    t.markSending(100)
    expect(t.needsFlush(100.5)).toBe(false)
    expect(t.needsFlush(101)).toBe(true)
    expect(t.needsFlush(100.5, true)).toBe(true)
  })

  test('a failed send keeps the position dirty for retry', () => {
    const t = createSyncTracker()
    t.markSending(100)
    t.markResult(100, false)
    expect(t.lastSynced).toBeNull()
    expect(t.needsFlush(100)).toBe(true)
  })

  test('a stale failure does not re-dirty a newer in-flight position', () => {
    const t = createSyncTracker()
    t.markSending(100)
    t.markSending(200)
    t.markResult(100, false)
    expect(t.lastSynced).toBe(200)
  })

  test('a successful send stays synchronized', () => {
    const t = createSyncTracker()
    t.markSending(100)
    t.markResult(100, true)
    expect(t.needsFlush(100.2)).toBe(false)
  })
})

describe('isPlaybackSyncSettled', () => {
  test('only ok responses (and a final 404) count as saved', () => {
    expect(isPlaybackSyncSettled({ ok: true, status: 200 })).toBe(true)
    expect(isPlaybackSyncSettled({ ok: false, status: 404 })).toBe(true)
    expect(isPlaybackSyncSettled({ ok: false, status: 500 })).toBe(false)
    expect(isPlaybackSyncSettled({ ok: false, status: 401 })).toBe(false)
    expect(isPlaybackSyncSettled({ ok: false, status: 400 })).toBe(false)
  })
})

describe('isValidSnapshotPosition', () => {
  test('rejects non-finite or negative positions', () => {
    expect(isValidSnapshotPosition(12)).toBe(true)
    expect(isValidSnapshotPosition(0)).toBe(true)
    expect(isValidSnapshotPosition(Number.NaN)).toBe(false)
    expect(isValidSnapshotPosition(-1)).toBe(false)
  })
})

describe('optimisticPlayback', () => {
  const now = Date.UTC(2026, 0, 1)

  test('applies the patched position and the server 95% completion rule', () => {
    const row = optimisticPlayback('r', { positionSec: 600, durationSec: 1800, clientUpdatedAtMs: 1 }, null, now)
    expect(row).toEqual({
      recordingId: 'r',
      positionSec: 600,
      durationSec: 1800,
      completed: false,
      updatedAt: new Date(now).toISOString()
    })
    expect(optimisticPlayback('r', { positionSec: 1750, durationSec: 1800 }, null, now).completed).toBe(true)
  })

  test('keeps the previous duration when the patch omits it and honours explicit flags', () => {
    const prev = { recordingId: 'r', positionSec: 1, durationSec: 1000, completed: false, updatedAt: '' }
    expect(optimisticPlayback('r', { positionSec: 10 }, prev, now).durationSec).toBe(1000)
    expect(optimisticPlayback('r', { positionSec: 10, durationSec: null, completed: false }, prev, now)).toMatchObject({
      durationSec: null,
      completed: false
    })
    expect(optimisticPlayback('r', { positionSec: 10, completed: true }, prev, now).completed).toBe(true)
  })
})

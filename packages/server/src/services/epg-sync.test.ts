import { describe, expect, test } from 'bun:test'
import { resolveActiveEndAt, shouldPruneEpg } from '@server/services/epg-sync'

const HOUR = 60 * 60 * 1000
const now = new Date('2026-12-20T00:00:00Z')
const at = (ms: number) => new Date(now.getTime() + ms)

describe('shouldPruneEpg', () => {
  const base = {
    now,
    incomingFutureCount: 40,
    maxIncomingEndAt: at(7 * 24 * HOUR),
    existingFutureCount: 50,
    existingMaxStartAt: at(7 * 24 * HOUR)
  }

  test('allows pruning for a full response', () => {
    expect(shouldPruneEpg(base)).toBe(true)
  })

  test('rejects an empty response', () => {
    expect(shouldPruneEpg({ ...base, incomingFutureCount: 0, maxIncomingEndAt: null })).toBe(false)
  })

  test('rejects a response with < 50% of the stored future programs', () => {
    expect(shouldPruneEpg({ ...base, incomingFutureCount: 24 })).toBe(false)
    expect(shouldPruneEpg({ ...base, incomingFutureCount: 25 })).toBe(true)
  })

  test('rejects a short-horizon burst that would wipe schedules later that day', () => {
    expect(shouldPruneEpg({ ...base, maxIncomingEndAt: at(2 * HOUR) })).toBe(false)
    expect(shouldPruneEpg({ ...base, maxIncomingEndAt: at(12 * HOUR) })).toBe(true)
  })

  test('small stored baselines prune on any non-empty response within the stored horizon', () => {
    expect(
      shouldPruneEpg({
        ...base,
        incomingFutureCount: 1,
        existingFutureCount: 5,
        existingMaxStartAt: at(HOUR),
        maxIncomingEndAt: at(HOUR)
      })
    ).toBe(true)
  })
})

describe('resolveActiveEndAt', () => {
  const startedAt = at(-HOUR)
  const current = at(30 * 60_000)

  test('extends to the new end (EPG overrun)', () => {
    expect(resolveActiveEndAt(current, at(HOUR), startedAt, now.getTime())).toEqual(at(HOUR))
  })

  test('accepts a shortening that stays more than 60s in the future', () => {
    expect(resolveActiveEndAt(current, at(10 * 60_000), startedAt, now.getTime())).toEqual(at(10 * 60_000))
  })

  test('rejects a shortening glitch within 60s of now', () => {
    expect(resolveActiveEndAt(current, at(30_000), startedAt, now.getTime())).toEqual(current)
    expect(resolveActiveEndAt(current, at(-HOUR), startedAt, now.getTime())).toEqual(current)
  })

  test('clamps to 24h after the actual recording start', () => {
    expect(resolveActiveEndAt(current, at(48 * HOUR), startedAt, now.getTime())).toEqual(at(23 * HOUR))
  })
})

import { describe, expect, test } from 'bun:test'
import { decidePendingSeek, isTimeSeekable, seekLanded } from '@/lib/pending-seek'

const ranges = (...pairs: [number, number][]) => ({
  length: pairs.length,
  start: (i: number) => pairs[i]?.[0] ?? Number.NaN,
  end: (i: number) => pairs[i]?.[1] ?? Number.NaN
})

describe('isTimeSeekable', () => {
  test('requires the target to lie inside a range, without slack', () => {
    expect(isTimeSeekable(ranges([0, 600]), 600)).toBe(true)
    expect(isTimeSeekable(ranges([0, 600]), 0)).toBe(true)
    expect(isTimeSeekable(ranges([0, 598]), 600)).toBe(false)
    expect(isTimeSeekable(ranges([0, 600]), 600.01)).toBe(false)
  })

  test('checks every range, not just the last one', () => {
    expect(isTimeSeekable(ranges([0, 100], [200, 300]), 150)).toBe(false)
    expect(isTimeSeekable(ranges([0, 100], [200, 300]), 50)).toBe(true)
    expect(isTimeSeekable(ranges([0, 100], [200, 300]), 250)).toBe(true)
  })

  test('rejects empty ranges and invalid targets', () => {
    expect(isTimeSeekable(ranges(), 10)).toBe(false)
    expect(isTimeSeekable(null, 10)).toBe(false)
    expect(isTimeSeekable(ranges([0, 100]), Number.NaN)).toBe(false)
    expect(isTimeSeekable(ranges([0, 100]), -1)).toBe(false)
    expect(isTimeSeekable(ranges([0, Number.POSITIVE_INFINITY]), 10)).toBe(false)
  })
})

describe('seekLanded', () => {
  test('accepts positions within tolerance only', () => {
    expect(seekLanded(600.4, 600)).toBe(true)
    expect(seekLanded(598.6, 600)).toBe(true)
    expect(seekLanded(590, 600)).toBe(false)
    expect(seekLanded(Number.NaN, 600)).toBe(false)
  })
})

describe('decidePendingSeek', () => {
  test('waits while the growing playlist has not reached the target', () => {
    expect(decidePendingSeek({ target: 900, ended: false, finalDurationSec: null, seekable: ranges([0, 899]) })).toBe(
      'wait'
    )
    expect(decidePendingSeek({ target: 900, ended: false, finalDurationSec: null, seekable: ranges() })).toBe('wait')
  })

  test('seeks once a range contains the target', () => {
    expect(decidePendingSeek({ target: 900, ended: false, finalDurationSec: null, seekable: ranges([0, 906]) })).toBe(
      'seek'
    )
  })

  test('reports ended when the target exceeds the final duration or playback ended', () => {
    expect(decidePendingSeek({ target: 1900, ended: false, finalDurationSec: 1800, seekable: ranges([0, 1800]) })).toBe(
      'ended'
    )
    expect(decidePendingSeek({ target: 100, ended: true, finalDurationSec: null, seekable: ranges([0, 1800]) })).toBe(
      'ended'
    )
  })

  test('a reachable target in a closed playlist seeks normally', () => {
    expect(decidePendingSeek({ target: 900, ended: false, finalDurationSec: 1800, seekable: ranges([0, 1800]) })).toBe(
      'seek'
    )
  })
})

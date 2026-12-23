import { describe, expect, test } from 'bun:test'
import { createTrailingTimer } from '@/lib/trailing-timer'

function fakeTimers() {
  let next = 1
  const pending = new Map<number, () => void>()
  return {
    api: {
      setTimeout: (fn: () => void) => {
        const id = next++
        pending.set(id, fn)
        return id
      },
      clearTimeout: (h: unknown) => {
        pending.delete(h as number)
      }
    },
    runAll() {
      const fns = [...pending.values()]
      pending.clear()
      for (const fn of fns) fn()
    },
    get size() {
      return pending.size
    }
  }
}

describe('createTrailingTimer', () => {
  test('coalesces a burst of schedules into a single trailing call', () => {
    const timers = fakeTimers()
    let calls = 0
    const t = createTrailingTimer(() => calls++, 500, timers.api)
    for (let i = 0; i < 50; i++) t.schedule()
    expect(timers.size).toBe(1)
    expect(calls).toBe(0)
    timers.runAll()
    expect(calls).toBe(1)
    expect(t.pending).toBe(false)
    t.schedule()
    timers.runAll()
    expect(calls).toBe(2)
  })

  test('cancel drops the pending call; flush runs it immediately', () => {
    const timers = fakeTimers()
    let calls = 0
    const t = createTrailingTimer(() => calls++, 500, timers.api)
    t.schedule()
    t.cancel()
    timers.runAll()
    expect(calls).toBe(0)
    t.schedule()
    t.flush()
    expect(calls).toBe(1)
    expect(timers.size).toBe(0)
    t.flush()
    expect(calls).toBe(1)
  })
})

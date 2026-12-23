export interface TrailingTimer {
  /** (Re)arms nothing if already pending: the first call within a window schedules exactly one run. */
  schedule(): void
  /** Runs the pending callback immediately (if any) and clears the timer. */
  flush(): void
  /** Drops the pending callback without running it. */
  cancel(): void
  readonly pending: boolean
}

interface TimerApi {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const defaultTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

/**
 * Coalesces bursts (e.g. per-tick encode progress events) into a single trailing call at most
 * once per `delayMs` window.
 */
export function createTrailingTimer(fn: () => void, delayMs: number, timers: TimerApi = defaultTimers): TrailingTimer {
  let handle: unknown = null
  return {
    schedule() {
      if (handle !== null) return
      handle = timers.setTimeout(() => {
        handle = null
        fn()
      }, delayMs)
    },
    flush() {
      if (handle === null) return
      timers.clearTimeout(handle)
      handle = null
      fn()
    },
    cancel() {
      if (handle === null) return
      timers.clearTimeout(handle)
      handle = null
    },
    get pending() {
      return handle !== null
    }
  }
}

/** Time ranges as exposed by `HTMLMediaElement.seekable` (structural so tests can fake it). */
export interface TimeRangesLike {
  readonly length: number
  start(index: number): number
  end(index: number): number
}

/** A seek is considered landed when the element reports a position this close to the target. */
export const SEEK_LANDED_TOLERANCE_SEC = 1.5
/** Treat targets within this distance of the final duration as "past the end". */
export const FINAL_END_EPSILON_SEC = 0.5

/** True when `t` lies inside one of the seekable ranges (inclusive, no slack). */
export function isTimeSeekable(ranges: TimeRangesLike | null | undefined, t: number): boolean {
  if (!ranges || !Number.isFinite(t) || t < 0) return false
  for (let i = 0; i < ranges.length; i++) {
    const start = ranges.start(i)
    const end = ranges.end(i)
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    if (t >= start && t <= end) return true
  }
  return false
}

/** Whether a completed seek actually reached the requested target. */
export function seekLanded(currentTime: number, target: number, tolerance = SEEK_LANDED_TOLERANCE_SEC): boolean {
  return Number.isFinite(currentTime) && Math.abs(currentTime - target) <= tolerance
}

export type PendingSeekDecision = 'wait' | 'seek' | 'ended'

export interface PendingSeekInput {
  target: number
  ended: boolean
  /** Final (closed playlist) duration, or null while the playlist is still growing. */
  finalDurationSec: number | null
  seekable: TimeRangesLike | null | undefined
}

/**
 * Decides what a deferred seek should do right now:
 * - `ended`: playback already ended, or the target lies beyond the final duration (it can never be reached)
 * - `seek`: the target is inside a seekable range
 * - `wait`: the growing EVENT playlist has not reached the target yet
 */
export function decidePendingSeek({
  target,
  ended,
  finalDurationSec,
  seekable
}: PendingSeekInput): PendingSeekDecision {
  if (ended) return 'ended'
  if (
    finalDurationSec !== null &&
    Number.isFinite(finalDurationSec) &&
    target >= finalDurationSec - FINAL_END_EPSILON_SEC
  )
    return 'ended'
  return isTimeSeekable(seekable, target) ? 'seek' : 'wait'
}

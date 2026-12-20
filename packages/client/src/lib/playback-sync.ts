import type { PatchRecordingPlayback, RecordingPlayback } from '@server/schemas/recording.dto'

/** Mirrors the server's auto-complete rule (`AUTO_COMPLETE_RATIO`) for optimistic cache updates. */
export const AUTO_COMPLETE_RATIO = 0.95

/**
 * Last `clientUpdatedAtMs` sent per recording. Module-level so the clock keeps increasing across
 * component remounts (leave + immediately revisit), where a per-hook ref would restart from `Date.now()`.
 */
const lastClientUpdatedAtMs = new Map<string, number>()

/** Strictly increasing epoch-ms per recording, even when called repeatedly within the same millisecond. */
export function nextClientUpdatedAtMs(
  recordingId: string,
  nowMs: number,
  store: Map<string, number> = lastClientUpdatedAtMs
): number {
  const prev = store.get(recordingId) ?? 0
  const next = Math.max(1, Math.floor(nowMs), prev + 1)
  store.set(recordingId, next)
  return next
}

/** Latest timestamp issued for a recording (used to ignore out-of-order PATCH responses). */
export function latestClientUpdatedAtMs(
  recordingId: string,
  store: Map<string, number> = lastClientUpdatedAtMs
): number | undefined {
  return store.get(recordingId)
}

/** Last known valid playback position, captured while the <video> is alive. */
export interface PlaybackSnapshot {
  positionSec: number
  durationSec: number | null
}

/** Only finite, non-negative positions are trustworthy snapshots. */
export function isValidSnapshotPosition(positionSec: number): boolean {
  return Number.isFinite(positionSec) && positionSec >= 0
}

/**
 * Tracks which position has been (or is being) synchronized. A failed send keeps the
 * position dirty so the next flush retries instead of assuming it was saved.
 */
export interface SyncTracker {
  /** Whether `positionSec` differs enough from the last saved/in-flight value to be sent. */
  needsFlush(positionSec: number, force?: boolean): boolean
  /** Records an in-flight send (dedupes repeated flushes of the same position). */
  markSending(positionSec: number): void
  /** Settles a send; a failure re-dirties the position unless a newer one has been sent since. */
  markResult(positionSec: number, ok: boolean): void
  readonly lastSynced: number | null
}

export function createSyncTracker(minDeltaSec = 1): SyncTracker {
  let last: number | null = null
  return {
    needsFlush(positionSec, force = false) {
      if (force || last === null) return true
      return Math.abs(positionSec - last) >= minDeltaSec
    },
    markSending(positionSec) {
      last = positionSec
    },
    markResult(positionSec, ok) {
      if (!ok && last === positionSec) last = null
    },
    get lastSynced() {
      return last
    }
  }
}

/**
 * Whether a PATCH response counts as saved. 404 (recording gone / pre-Phase-2 server) is final:
 * retrying can never succeed, so it is treated as settled rather than kept dirty forever.
 */
export function isPlaybackSyncSettled(res: Pick<Response, 'ok' | 'status'>): boolean {
  return res.ok || res.status === 404
}

/** Optimistic playback row derived from a PATCH body (server reconciles on success). */
export function optimisticPlayback(
  recordingId: string,
  body: PatchRecordingPlayback,
  previous: RecordingPlayback | null | undefined,
  nowMs: number
): RecordingPlayback {
  const durationSec = body.durationSec === undefined ? (previous?.durationSec ?? null) : body.durationSec
  const completed =
    body.completed ?? (durationSec !== null && durationSec > 0 && body.positionSec >= durationSec * AUTO_COMPLETE_RATIO)
  return {
    recordingId,
    positionSec: body.positionSec,
    durationSec,
    completed,
    updatedAt: new Date(nowMs).toISOString()
  }
}

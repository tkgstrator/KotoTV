// Per-recording stream lifecycle: admission barrier, lease-drain listeners and lease accounting.
//
// The barrier serialises cache invalidation / original-file deletion against VOD + chase admission:
// - `withRecordingBarrier(id, fn)` runs `fn` exclusively (FIFO per recording).
// - `waitForRecordingBarrier(id)` makes an admission wait until no barrier is held. When none is held it
//   returns WITHOUT yielding, so the caller can register its `pending` boot in the same tick; any barrier
//   acquired afterwards therefore observes the boot through `hasActiveRecordingLeases`.

import { logger } from '@server/lib/logger'
import { recordingIdOfKey } from '@server/services/stream-boot'
import {
  byKey,
  expiredVodLeases,
  leases,
  pending,
  pendingTranscodeKeys,
  revivalRecordingIds,
  setRecordingIdleObserver
} from '@server/services/stream-state'

const lifecycleLogger = logger.child({ module: 'stream-lifecycle' })

const barriers = new Map<string, Promise<void>>()
const drainListeners = new Set<(recordingId: string) => void>()
/** Drain notifications swallowed while a barrier was held; replayed once (and only then) on release. */
const suppressedDrains = new Set<string>()

/** Resolves once no barrier is held for `recordingId`. Synchronous (no await) when none is held. */
export function waitForRecordingBarrier(recordingId: string): Promise<void> | null {
  if (!barriers.has(recordingId)) return null
  return (async () => {
    for (let b = barriers.get(recordingId); b; b = barriers.get(recordingId)) await b
  })()
}

export function isRecordingBarrierHeld(recordingId: string): boolean {
  return barriers.has(recordingId)
}

/** Run `fn` while holding the exclusive per-recording admission barrier. */
export async function withRecordingBarrier<T>(recordingId: string, fn: () => Promise<T>): Promise<T> {
  const prev = barriers.get(recordingId) ?? Promise.resolve()
  let release: () => void = () => {}
  const mine = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => mine)
  barriers.set(recordingId, tail)
  try {
    await prev
    return await fn()
  } finally {
    release()
    if (barriers.get(recordingId) === tail) {
      barriers.delete(recordingId)
      // Replay only a drain that was actually suppressed (never re-fire unconditionally: a listener
      // that re-enters the barrier would otherwise loop forever).
      if (suppressedDrains.delete(recordingId)) queueMicrotask(() => maybeFireDrained(recordingId))
    }
  }
}

/**
 * True while any lease, running / completed-but-leased session, pending boot, pending transcode or
 * in-flight lease revival references the recording (any audio variant, VOD or chase).
 */
export function hasActiveRecordingLeases(recordingId: string): boolean {
  for (const key of byKey.keys()) if (recordingIdOfKey(key) === recordingId) return true
  for (const key of pending.keys()) if (recordingIdOfKey(key) === recordingId) return true
  for (const key of pendingTranscodeKeys) if (recordingIdOfKey(key) === recordingId) return true
  for (const lease of leases.values()) if (recordingIdOfKey(lease.key) === recordingId) return true
  for (const id of revivalRecordingIds.values()) if (id === recordingId) return true
  return false
}

/** True when an expired (revivable) VOD lease still references the recording. */
export function hasRevivableLeases(recordingId: string): boolean {
  for (const entry of expiredVodLeases.values()) if (entry.recordingId === recordingId) return true
  return false
}

/** Subscribe to "no lease / session / boot references recordingId anymore". Idempotent unsubscribe. */
export function onRecordingLeasesDrained(listener: (recordingId: string) => void): () => void {
  drainListeners.add(listener)
  return () => {
    drainListeners.delete(listener)
  }
}

function maybeFireDrained(recordingId: string): void {
  if (drainListeners.size === 0) return
  if (hasActiveRecordingLeases(recordingId)) return
  if (barriers.has(recordingId)) {
    suppressedDrains.add(recordingId)
    return
  }
  for (const fn of [...drainListeners]) {
    try {
      fn(recordingId)
    } catch (err) {
      lifecycleLogger.warn({ recordingId, err }, 'lease drain listener failed')
    }
  }
}

setRecordingIdleObserver(maybeFireDrained)

/**
 * Under the barrier: when the recording has no active lease, run `invalidate` (kill sessions + remove
 * caches) then `onIdle`, and resolve true. Otherwise resolve false without touching anything.
 */
export async function invalidateIfIdleUnderBarrier(
  recordingId: string,
  invalidate: () => Promise<void>,
  onIdle: () => Promise<void>
): Promise<boolean> {
  return withRecordingBarrier(recordingId, async () => {
    if (hasActiveRecordingLeases(recordingId)) return false
    await invalidate()
    await onIdle()
    return true
  })
}

export function _resetStreamLifecycleForTests(): void {
  barriers.clear()
  drainListeners.clear()
  suppressedDrains.clear()
}

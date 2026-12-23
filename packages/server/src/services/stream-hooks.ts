// Late-bound stream-manager hooks so encode-queue / encode-runner / recording-deletion never import
// stream-manager (no cycles). stream-manager binds the real implementation at module init; the
// defaults describe a server with zero active streams.

import type { StreamHooks } from '@server/services/recording-types'

const DEFAULT_HOOKS: StreamHooks = {
  hasActiveRecordingLeases: () => false,
  activeLiveCount: () => 0,
  activeVodTranscodeCount: () => 0,
  onRecordingLeasesDrained: () => () => {},
  invalidateRecordingCache: async () => {},
  invalidateRecordingCacheIfIdle: async (_recordingId, onIdle) => {
    await onIdle()
    return true
  }
}

let hooks: StreamHooks = DEFAULT_HOOKS

/** Bind stream hooks (missing keys keep their default). Returns an idempotent unbind. */
export function registerStreamHooks(next: Partial<StreamHooks>): () => void {
  const previous = hooks
  const bound: StreamHooks = { ...DEFAULT_HOOKS, ...next }
  hooks = bound
  return () => {
    if (hooks === bound) hooks = previous
  }
}

/**
 * Live view of the currently bound hooks. Always call through this object (e.g.
 * `streamHooks.activeLiveCount()`) — never destructure, or later registrations are missed.
 */
export const streamHooks: StreamHooks = {
  hasActiveRecordingLeases: (recordingId) => hooks.hasActiveRecordingLeases(recordingId),
  activeLiveCount: () => hooks.activeLiveCount(),
  activeVodTranscodeCount: () => hooks.activeVodTranscodeCount(),
  onRecordingLeasesDrained: (listener) => hooks.onRecordingLeasesDrained(listener),
  invalidateRecordingCache: (recordingId) => hooks.invalidateRecordingCache(recordingId),
  invalidateRecordingCacheIfIdle: (recordingId, onIdle) => hooks.invalidateRecordingCacheIfIdle(recordingId, onIdle)
}

export function _resetStreamHooksForTests(): void {
  hooks = DEFAULT_HOOKS
}

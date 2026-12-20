// Late-bound encode queue hooks so recording-manager / recording-session / recording-recovery /
// recording-deletion / stream-state can reach the encode queue without importing it (no cycles).
// startEncodeQueue() binds the real implementation; until then every hook is a safe no-op.

import { logger } from '@server/lib/logger'
import type { EncodeHooks } from '@server/services/recording-types'

const hookLogger = logger.child({ module: 'encode-hooks' })

const DEFAULT_HOOKS: EncodeHooks = {
  notifyJobEnqueued: () => {},
  cancelForRecording: async () => {},
  notifyActivityChanged: () => {}
}

let hooks: EncodeHooks = DEFAULT_HOOKS

/** Bind encode queue hooks (missing keys keep their no-op default). Returns an idempotent unbind. */
export function registerEncodeHooks(next: Partial<EncodeHooks>): () => void {
  const bound: EncodeHooks = { ...DEFAULT_HOOKS, ...next }
  hooks = bound
  return () => {
    if (hooks === bound) hooks = DEFAULT_HOOKS
  }
}

export function getEncodeHooks(): EncodeHooks {
  return hooks
}

/** Wake the encode queue after a job was inserted. Never throws. */
export function notifyEncodeJobEnqueued(): void {
  try {
    hooks.notifyJobEnqueued()
  } catch (err) {
    hookLogger.warn({ err }, 'encode notifyJobEnqueued hook failed')
  }
}

/** Server activity changed (live / recording / VOD / chase / benchmark start or end). Never throws. */
export function notifyEncodeActivityChanged(): void {
  try {
    hooks.notifyActivityChanged()
  } catch (err) {
    hookLogger.warn({ err }, 'encode notifyActivityChanged hook failed')
  }
}

/** Cancel + await every encode job of a recording (call BEFORE deleting it). Errors propagate. */
export function cancelEncodeJobsForRecordingHook(recordingId: string): Promise<void> {
  return hooks.cancelForRecording(recordingId)
}

export function _resetEncodeHooksForTests(): void {
  hooks = DEFAULT_HOOKS
}

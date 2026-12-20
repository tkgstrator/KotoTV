import type { RecordingEvent } from '@server/schemas/recording.dto'

/**
 * Typed recording SSE event bus.
 *
 * Lives in its own module (no route/service imports) so that routes/recordings.ts,
 * recording-manager, recording-thumbnail, recording-deletion, epg-sync and rule-matcher can all
 * publish events without circular imports.
 */
type RecordingEventListener = (event: RecordingEvent) => void

const subscribers = new Set<RecordingEventListener>()

/** Publish an event to every subscriber. A throwing subscriber is dropped, never propagated. */
export function emitRecordingEvent(event: RecordingEvent): void {
  for (const fn of [...subscribers]) {
    try {
      fn(event)
    } catch {
      subscribers.delete(fn)
    }
  }
}

/** Subscribe to recording events. Returns an idempotent unsubscribe function. */
export function subscribeRecordingEvents(fn: RecordingEventListener): () => void {
  subscribers.add(fn)
  return () => {
    subscribers.delete(fn)
  }
}

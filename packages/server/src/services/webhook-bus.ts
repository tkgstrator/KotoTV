// Circular-import-free webhook event bus. Producers (recording-session, recording-recovery,
// schedule-conflicts, encode-runner, ...) call emitWebhook(); the webhook notifier registers a sink.
// Emission is synchronous, never throws and never blocks the producer.

import type { WEBHOOK_EVENT_NAMES } from '@server/lib/config'
import type { DeliveredWebhookEvent, WebhookEvent, WebhookEventName } from '@server/services/recording-types'

export type WebhookSink = (event: DeliveredWebhookEvent) => void

// Compile-time guard: the config allowlist catalog and the typed event union must stay identical.
type ConfigEventName = (typeof WEBHOOK_EVENT_NAMES)[number]
type AssertSame<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
const _catalogInSync: AssertSame<ConfigEventName, WebhookEventName> = true
void _catalogInSync

const sinks = new Set<WebhookSink>()

/** Publish a webhook event to every registered sink. Sink errors are swallowed. */
export function emitWebhook(event: WebhookEvent): void {
  if (sinks.size === 0) return
  const delivered = { ...event, timestamp: event.timestamp ?? new Date().toISOString() } as DeliveredWebhookEvent
  for (const sink of [...sinks]) {
    try {
      sink(delivered)
    } catch {
      // A failing sink must never affect the producer (recording/encode lifecycle).
    }
  }
}

/** Register a sink (the webhook notifier). Returns an idempotent unregister function. */
export function registerWebhookSink(sink: WebhookSink): () => void {
  sinks.add(sink)
  return () => {
    sinks.delete(sink)
  }
}

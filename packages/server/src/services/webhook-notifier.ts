// Webhook delivery engine. Subscribes to webhook-bus and delivers each event to every configured
// endpoint through a per-endpoint sequential worker: bounded drop-oldest queue (separate from the
// `inFlight` flag), retry with 429 Retry-After, and an exhausted-delivery circuit breaker.
// Every attempt goes through the IP-pinned POST (re-resolving + re-validating DNS each time).
// Logs carry only `{ endpointId, origin }` and sanitized error codes - never URLs or error objects.

import { env, webhookEvents, webhookUrls } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import type { DeliveredWebhookEvent } from '@server/services/recording-types'
import { registerWebhookSink } from '@server/services/webhook-bus'
import {
  detectFormat,
  endpointIdFor,
  formatPayload,
  safeOrigin,
  sanitizeError,
  type WebhookFormat
} from '@server/services/webhook-formatters'
import {
  type PostPinnedOptions,
  type PostPinnedResult,
  postPinnedWebhook,
  validateWebhookUrl,
  WebhookBlockedError
} from '@server/services/webhook-ssrf'

export const MAX_ENDPOINT_QUEUE = 100
export const MAX_ATTEMPTS = 3
export const RETRY_DELAYS_MS = [0, 1_000, 4_000] as const
export const MAX_RETRY_AFTER_MS = 15_000
export const BREAKER_THRESHOLD = 5
export const BREAKER_BASE_COOLDOWN_MS = 60_000
export const BREAKER_MAX_COOLDOWN_MS = 300_000
export const DISK_LOW_INTERVAL_MS = 15 * 60_000
export const STOP_GRACE_MS = 2_000

type LogFn = (obj: Record<string, unknown>, msg: string) => void
export type WebhookNotifierOptions = {
  urls?: readonly string[]
  events?: ReadonlySet<string> | '*'
  timeoutMs?: number
  allowPrivateNetworks?: boolean
  post?: (opts: PostPinnedOptions) => Promise<PostPinnedResult>
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  now?: () => number
  log?: { info: LogFn; warn: LogFn }
}

type BreakerState = 'closed' | 'open' | 'half_open'
type Endpoint = {
  id: string
  origin: string
  url: URL
  format: WebhookFormat
  pending: DeliveredWebhookEvent[]
  inFlight: boolean
  breaker: BreakerState
  consecutiveFailures: number
  openAttempts: number
  openUntil: number
}
type Outcome = { ok: true } | { ok: false; abandoned: boolean }

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })

/** Numeric `Retry-After` (seconds) capped at MAX_RETRY_AFTER_MS; HTTP-date form is ignored. */
export function parseRetryAfterMs(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null
  return Math.min(MAX_RETRY_AFTER_MS, Number(value.trim()) * 1000)
}

type Runtime = {
  endpoints: Endpoint[]
  options: Required<Omit<WebhookNotifierOptions, 'urls' | 'events'>>
  events: ReadonlySet<string> | '*'
  waitAbort: AbortController
  requestAbort: AbortController
  workers: Set<Promise<void>>
  diskLowSeen: Map<string, number>
  stopping: boolean
  unregister: () => void
}

let runtime: Runtime | null = null
const wLogger = logger.child({ module: 'webhook' })

function log(
  rt: Runtime,
  level: 'info' | 'warn',
  ep: Endpoint | null,
  msg: string,
  extra: Record<string, unknown> = {}
) {
  const base = ep ? { endpointId: ep.id, origin: ep.origin } : {}
  rt.options.log[level]({ ...base, ...extra }, msg)
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

async function attemptDelivery(rt: Runtime, ep: Endpoint, body: string, maxAttempts: number): Promise<Outcome> {
  let nextDelay = 0
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await rt.options.sleep(nextDelay, rt.waitAbort.signal)
    if (rt.stopping && attempt > 0) return { ok: false, abandoned: true }
    nextDelay = RETRY_DELAYS_MS[Math.min(attempt + 1, RETRY_DELAYS_MS.length - 1)] ?? 4_000
    let res: PostPinnedResult
    try {
      res = await rt.options.post({
        url: ep.url,
        body,
        timeoutMs: rt.options.timeoutMs,
        signal: rt.requestAbort.signal,
        allowPrivateNetworks: rt.options.allowPrivateNetworks
      })
    } catch (err) {
      const blocked = err instanceof WebhookBlockedError
      log(rt, 'warn', ep, blocked ? 'webhook target rejected' : 'webhook delivery error', {
        ...sanitizeError(err),
        attempt: attempt + 1
      })
      if (blocked || rt.stopping) return { ok: false, abandoned: rt.stopping }
      continue
    }
    if (res.status >= 200 && res.status < 300) return { ok: true }
    log(rt, 'warn', ep, 'webhook endpoint returned non-success', { statusCode: res.status, attempt: attempt + 1 })
    if (res.status === 429) nextDelay = parseRetryAfterMs(res.retryAfter) ?? nextDelay
    else if (res.status < 500) return { ok: false, abandoned: false } // 3xx / other 4xx: not retryable
  }
  return { ok: false, abandoned: false }
}

function recordOutcome(rt: Runtime, ep: Endpoint, ok: boolean): void {
  if (ok) {
    if (ep.breaker !== 'closed') log(rt, 'info', ep, 'webhook circuit closed')
    ep.breaker = 'closed'
    ep.consecutiveFailures = 0
    ep.openAttempts = 0
    return
  }
  ep.consecutiveFailures += 1
  if (ep.breaker === 'half_open' || ep.consecutiveFailures >= BREAKER_THRESHOLD) {
    ep.breaker = 'open'
    ep.openAttempts += 1
    const cooldown = Math.min(BREAKER_MAX_COOLDOWN_MS, BREAKER_BASE_COOLDOWN_MS * 2 ** (ep.openAttempts - 1))
    ep.openUntil = rt.options.now() + cooldown
    log(rt, 'warn', ep, 'webhook circuit opened', { cooldownMs: cooldown, failures: ep.consecutiveFailures })
  }
}

async function runWorker(rt: Runtime, ep: Endpoint): Promise<void> {
  try {
    for (let event = ep.pending.shift(); event; event = ep.pending.shift()) {
      if (ep.breaker === 'open') {
        if (rt.options.now() < ep.openUntil) continue // drop while the circuit is open
        ep.breaker = 'half_open' // this event is the single probe
      }
      const body = JSON.stringify(formatPayload(ep.format, event))
      const outcome = await attemptDelivery(rt, ep, body, ep.breaker === 'half_open' ? 1 : MAX_ATTEMPTS)
      if (!outcome.ok && outcome.abandoned) continue
      recordOutcome(rt, ep, outcome.ok)
    }
  } finally {
    ep.inFlight = false
  }
}

function pump(rt: Runtime, ep: Endpoint): void {
  if (ep.inFlight || ep.pending.length === 0) return
  ep.inFlight = true
  const worker = runWorker(rt, ep)
  rt.workers.add(worker)
  void worker.finally(() => rt.workers.delete(worker))
}

function enqueue(rt: Runtime, ep: Endpoint, event: DeliveredWebhookEvent): void {
  if (ep.pending.length >= MAX_ENDPOINT_QUEUE) {
    ep.pending.shift()
    log(rt, 'warn', ep, 'webhook queue full; dropped oldest event', { event: event.event })
  }
  ep.pending.push(event)
  pump(rt, ep)
}

function onEvent(rt: Runtime, event: DeliveredWebhookEvent): void {
  if (rt.stopping) return
  if (rt.events !== '*' && !rt.events.has(event.event)) return
  if (event.event === 'disk_low') {
    const now = rt.options.now()
    const last = rt.diskLowSeen.get(event.data.dir)
    if (last !== undefined && now - last < DISK_LOW_INTERVAL_MS) return
    rt.diskLowSeen.set(event.data.dir, now)
    if (rt.diskLowSeen.size > 64) {
      for (const [dir, ts] of rt.diskLowSeen) if (now - ts >= DISK_LOW_INTERVAL_MS) rt.diskLowSeen.delete(dir)
    }
  }
  for (const ep of rt.endpoints) enqueue(rt, ep, event)
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/** Subscribe to webhook-bus. Must run BEFORE startRecordingManager() so recovery can emit webhooks. */
export function initWebhookNotifier(options: WebhookNotifierOptions = {}): void {
  runtime?.unregister()
  runtime = null
  const urls = options.urls ?? webhookUrls
  if (urls.length === 0) return
  const resolved: Runtime['options'] = {
    timeoutMs: options.timeoutMs ?? env.WEBHOOK_TIMEOUT_MS,
    allowPrivateNetworks: options.allowPrivateNetworks ?? env.WEBHOOK_ALLOW_PRIVATE_NETWORKS,
    post: options.post ?? postPinnedWebhook,
    sleep: options.sleep ?? defaultSleep,
    now: options.now ?? Date.now,
    log: options.log ?? { info: (o, m) => wLogger.info(o, m), warn: (o, m) => wLogger.warn(o, m) }
  }
  const endpoints: Endpoint[] = []
  urls.forEach((raw, index) => {
    const id = endpointIdFor(index)
    try {
      const url = validateWebhookUrl(raw, resolved.allowPrivateNetworks)
      endpoints.push({
        id,
        origin: url.origin,
        url,
        format: detectFormat(url),
        pending: [],
        inFlight: false,
        breaker: 'closed',
        consecutiveFailures: 0,
        openAttempts: 0,
        openUntil: 0
      })
    } catch (err) {
      resolved.log.warn({ endpointId: id, origin: safeOrigin(raw), ...sanitizeError(err) }, 'webhook endpoint disabled')
    }
  })
  if (endpoints.length === 0) return
  const rt: Runtime = {
    endpoints,
    options: resolved,
    events: options.events ?? webhookEvents,
    waitAbort: new AbortController(),
    requestAbort: new AbortController(),
    workers: new Set(),
    diskLowSeen: new Map(),
    stopping: false,
    unregister: () => {}
  }
  rt.unregister = registerWebhookSink((event) => onEvent(rt, event))
  runtime = rt
  resolved.log.info(
    { endpoints: endpoints.map((e) => ({ endpointId: e.id, origin: e.origin })) },
    'webhook notifier ready'
  )
}

/**
 * Stop accepting events, abort retry waits, and give queued/in-flight deliveries up to
 * STOP_GRACE_MS to settle before aborting their requests. Never throws.
 */
export async function stopWebhookNotifier(graceMs = STOP_GRACE_MS): Promise<void> {
  const rt = runtime
  if (!rt) return
  runtime = null
  rt.unregister()
  rt.stopping = true
  rt.waitAbort.abort()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, graceMs)
  })
  const settled = (async () => {
    while (rt.workers.size > 0) await Promise.allSettled([...rt.workers])
  })()
  await Promise.race([settled, deadline])
  if (timer) clearTimeout(timer)
  for (const ep of rt.endpoints) ep.pending.length = 0
  rt.requestAbort.abort()
  await Promise.race([settled, new Promise<void>((r) => setTimeout(r, 250).unref?.())])
}

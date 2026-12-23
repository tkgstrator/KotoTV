// mirakc `GET /events` Server-Sent Events subscriber: real-time EPG updates (`epg.programs-updated`).
// A spec-compliant (WHATWG) SSE parser feeds a per-service debounce -> bounded sync pool; a single
// trailing timer coalesces the `epg-synced` event + one rule-matcher pass across services.
// Leader-scoped: stops itself (via registerLeaderStopHook) when the advisory lock is lost.

import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { emitRecordingEvent } from '@server/services/recording-events'
import { getLeaderGeneration, isLeaderLockHeld, registerLeaderStopHook } from '@server/services/recording-lock'

const sseLogger = logger.child({ module: 'mirakc-sse' })

export const MAX_FRAME_BYTES = 1_048_576

// ---------------------------------------------------------------------------
// WHATWG SSE parser (bytes in, dispatched events out)
// ---------------------------------------------------------------------------

export type SseMessage = { event: string; data: string }

export class SseFrameTooLargeError extends Error {
  override name = 'SseFrameTooLargeError'
}

export class SseParser {
  retryMs: number | null = null
  private readonly decoder = new TextDecoder('utf-8')
  private buf = ''
  private bomChecked = false
  private skipLf = false
  private eventType = ''
  private dataLines: string[] = []
  private frameBytes = 0

  /** Feed raw bytes; returns every event completed by a blank line. Throws SseFrameTooLargeError. */
  feed(chunk: Uint8Array): SseMessage[] {
    let text = this.decoder.decode(chunk, { stream: true })
    if (!this.bomChecked && text.length > 0) {
      this.bomChecked = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    if (this.skipLf && text.length > 0) {
      if (text.startsWith('\n')) text = text.slice(1)
      this.skipLf = false
    }
    this.buf += text
    const out: SseMessage[] = []
    let start = 0
    for (let i = 0; i < this.buf.length; i++) {
      const c = this.buf[i]
      if (c !== '\n' && c !== '\r') continue
      const msg = this.line(this.buf.slice(start, i))
      if (msg) out.push(msg)
      if (c === '\r') {
        if (this.buf[i + 1] === '\n') i++
        else if (i + 1 === this.buf.length) this.skipLf = true // `\r` | `\n` split across chunks
      }
      start = i + 1
    }
    this.buf = this.buf.slice(start)
    if (this.frameBytes + Buffer.byteLength(this.buf) > MAX_FRAME_BYTES)
      throw new SseFrameTooLargeError('frame too large')
    return out
  }

  /** EOF: an incomplete (un-terminated) frame or line is discarded, never dispatched. */
  end(): void {
    this.buf = ''
    this.dataLines = []
    this.eventType = ''
    this.frameBytes = 0
  }

  private line(line: string): SseMessage | null {
    if (line === '') {
      const msg =
        this.dataLines.length > 0 ? { event: this.eventType || 'message', data: this.dataLines.join('\n') } : null
      this.dataLines = []
      this.eventType = ''
      this.frameBytes = 0
      return msg
    }
    this.frameBytes += Buffer.byteLength(line) + 1
    if (this.frameBytes > MAX_FRAME_BYTES) throw new SseFrameTooLargeError('frame too large')
    if (line.startsWith(':')) return null // comment
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') this.eventType = value
    else if (field === 'data') this.dataLines.push(value)
    else if (field === 'retry' && /^\d+$/.test(value)) this.retryMs = Math.min(60_000, Math.max(1_000, Number(value)))
    return null
  }
}

// ---------------------------------------------------------------------------
// Subscriber
// ---------------------------------------------------------------------------

export type MirakcSseOptions = {
  url?: string
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>
  syncService?: (serviceId: number) => Promise<{ upserted: number }>
  runMatcher?: () => Promise<unknown>
  emitSynced?: (upserted: number) => void
  isLeaderHeld?: () => boolean
  getGeneration?: () => number
  random?: () => number
  connectTimeoutMs?: number
  idleTimeoutMs?: number
  healthyAfterMs?: number
  serviceDebounceMs?: number
  emitDebounceMs?: number
  baseRetryMs?: number
  maxSyncConcurrency?: number
}

type Runtime = Required<MirakcSseOptions> & {
  stopped: boolean
  generation: number
  abort: AbortController
  retryMs: number
  attempt: number
  serviceTimers: Map<number, ReturnType<typeof setTimeout>>
  queue: number[]
  running: Set<Promise<void>>
  coalesced: number
  emitTimer: ReturnType<typeof setTimeout> | null
  loop: Promise<void>
  unregisterStopHook: () => void
}

let current: Runtime | null = null

const errName = (err: unknown) => (err instanceof Error ? err.name : 'UnknownError')
const isAbort = (rt: Runtime) => rt.stopped || rt.abort.signal.aborted
const leaderLost = (rt: Runtime) => !rt.isLeaderHeld() || rt.getGeneration() !== rt.generation

export function backoffDelayMs(attempt: number, baseMs: number, random: () => number): number {
  const delay = Math.min(60_000, baseMs * 2 ** Math.min(attempt, 6))
  return Math.round(delay * (0.5 + random() * 0.5))
}

function sleepAbortable(rt: Runtime, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (isAbort(rt)) return resolve()
    const done = () => {
      clearTimeout(timer)
      rt.abort.signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    rt.abort.signal.addEventListener('abort', done, { once: true })
  })
}

// --- sync scheduling --------------------------------------------------------

function armEmitTimer(rt: Runtime): void {
  if (rt.emitTimer) clearTimeout(rt.emitTimer)
  rt.emitTimer = setTimeout(() => {
    rt.emitTimer = null
    const upserted = rt.coalesced
    rt.coalesced = 0
    if (rt.stopped || leaderLost(rt) || upserted <= 0) return
    rt.emitSynced(upserted)
    const run = rt
      .runMatcher()
      .catch((err) => sseLogger.warn({ errorName: errName(err) }, 'rule matcher after sse sync failed'))
      .then(() => {})
    rt.running.add(run)
    void run.finally(() => rt.running.delete(run))
  }, rt.emitDebounceMs)
}

function pumpQueue(rt: Runtime): void {
  while (!rt.stopped && rt.queue.length > 0 && rt.running.size < rt.maxSyncConcurrency) {
    const serviceId = rt.queue.shift() as number
    const task = (async () => {
      try {
        const { upserted } = await rt.syncService(serviceId)
        if (rt.stopped || leaderLost(rt)) return
        rt.coalesced += upserted
        armEmitTimer(rt)
      } catch (err) {
        sseLogger.warn({ serviceId, errorName: errName(err) }, 'sse service sync failed')
      }
    })()
    rt.running.add(task)
    void task.finally(() => {
      rt.running.delete(task)
      pumpQueue(rt)
    })
  }
}

function scheduleServiceSync(rt: Runtime, serviceId: number): void {
  const existing = rt.serviceTimers.get(serviceId)
  if (existing) clearTimeout(existing)
  rt.serviceTimers.set(
    serviceId,
    setTimeout(() => {
      rt.serviceTimers.delete(serviceId)
      if (rt.stopped || leaderLost(rt)) return
      if (!rt.queue.includes(serviceId)) rt.queue.push(serviceId)
      pumpQueue(rt)
    }, rt.serviceDebounceMs)
  )
}

function handleMessage(rt: Runtime, msg: SseMessage): void {
  if (msg.event !== 'epg.programs-updated') return
  let serviceId: unknown
  try {
    serviceId = (JSON.parse(msg.data) as { serviceId?: unknown } | null)?.serviceId
  } catch {
    sseLogger.warn('ignored epg.programs-updated with invalid JSON')
    return
  }
  if (typeof serviceId !== 'number' || !Number.isSafeInteger(serviceId) || serviceId <= 0) {
    sseLogger.warn('ignored epg.programs-updated with invalid serviceId')
    return
  }
  scheduleServiceSync(rt, serviceId)
}

// --- connection -------------------------------------------------------------

type ConnectResult = 'retry' | 'permanent'

async function connectOnce(rt: Runtime): Promise<ConnectResult> {
  const conn = new AbortController()
  const onStop = () => conn.abort()
  rt.abort.signal.addEventListener('abort', onStop, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => conn.abort(), rt.connectTimeoutMs)
  let healthyTimer: ReturnType<typeof setTimeout> | undefined
  const parser = new SseParser()
  try {
    const res = await rt.fetchFn(rt.url, {
      headers: { Accept: 'text/event-stream', 'User-Agent': 'KotoTV', 'Cache-Control': 'no-cache' },
      signal: conn.signal
    })
    clearTimeout(timer)
    timer = undefined
    if (res.status === 204) {
      await res.body?.cancel().catch(() => {})
      sseLogger.info('mirakc /events returned 204; not reconnecting')
      return 'permanent'
    }
    // Exact media type (parameters stripped): `text/event-stream-extra` etc. are rejected.
    const type = (res.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase()
    if (res.status !== 200 || type !== 'text/event-stream' || !res.body) {
      await res.body?.cancel().catch(() => {})
      sseLogger.warn({ statusCode: res.status }, 'mirakc /events rejected; will reconnect')
      return 'retry'
    }
    healthyTimer = setTimeout(() => {
      rt.attempt = 0
    }, rt.healthyAfterMs)
    const reader = res.body.getReader()
    const armIdle = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => conn.abort(), rt.idleTimeoutMs)
    }
    armIdle()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      armIdle()
      for (const msg of parser.feed(value)) handleMessage(rt, msg)
    }
    parser.end()
  } catch (err) {
    if (!isAbort(rt)) {
      const idle = conn.signal.aborted
      sseLogger.warn({ errorName: errName(err), idleTimeout: idle }, 'mirakc /events connection ended')
    }
  } finally {
    if (timer) clearTimeout(timer)
    if (healthyTimer) clearTimeout(healthyTimer)
    if (parser.retryMs !== null) rt.retryMs = parser.retryMs // server-provided `retry:` (clamped 1s..60s)
    rt.abort.signal.removeEventListener('abort', onStop)
    conn.abort()
  }
  return 'retry'
}

async function runLoop(rt: Runtime): Promise<void> {
  while (!isAbort(rt) && !leaderLost(rt)) {
    const result = await connectOnce(rt)
    if (result === 'permanent' || isAbort(rt)) return
    const delay = backoffDelayMs(rt.attempt, rt.retryMs, rt.random)
    rt.attempt += 1
    await sleepAbortable(rt, delay)
  }
}

// --- lifecycle --------------------------------------------------------------

/** Start the subscriber. No-op (info log) when mocked/disabled or when this process is not the leader. */
export function startMirakcSseSubscriber(options: MirakcSseOptions = {}): void {
  if (current) return
  if (env.MIRAKC_MOCK_STREAM || !env.MIRAKC_SSE_ENABLED) {
    sseLogger.info({ mock: env.MIRAKC_MOCK_STREAM, enabled: env.MIRAKC_SSE_ENABLED }, 'mirakc sse subscriber skipped')
    return
  }
  const isLeaderHeld = options.isLeaderHeld ?? isLeaderLockHeld
  if (!isLeaderHeld()) {
    sseLogger.warn('mirakc sse subscriber not started: leader lock not held')
    return
  }
  const rt: Runtime = {
    url: options.url ?? `${env.MIRAKC_URL.replace(/\/+$/, '')}/events`,
    fetchFn: options.fetchFn ?? ((url, init) => fetch(url, init)),
    // Lazy: keeps this module's import graph tiny (epg-sync / rule-matcher pull in the whole recording stack).
    syncService:
      options.syncService ??
      (async (serviceId) => (await import('@server/services/epg-sync')).syncServicePrograms(serviceId)),
    runMatcher: options.runMatcher ?? (async () => (await import('@server/services/rule-matcher')).runRuleMatcher()),
    emitSynced: options.emitSynced ?? ((upserted) => emitRecordingEvent({ type: 'epg-synced', upserted, deleted: 0 })),
    isLeaderHeld,
    getGeneration: options.getGeneration ?? getLeaderGeneration,
    random: options.random ?? Math.random,
    connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
    idleTimeoutMs: options.idleTimeoutMs ?? 180_000,
    healthyAfterMs: options.healthyAfterMs ?? 30_000,
    serviceDebounceMs: options.serviceDebounceMs ?? 2_000,
    emitDebounceMs: options.emitDebounceMs ?? 5_000,
    baseRetryMs: options.baseRetryMs ?? 1_000,
    maxSyncConcurrency: options.maxSyncConcurrency ?? 2,
    stopped: false,
    generation: (options.getGeneration ?? getLeaderGeneration)(),
    abort: new AbortController(),
    retryMs: options.baseRetryMs ?? 1_000,
    attempt: 0,
    serviceTimers: new Map(),
    queue: [],
    running: new Set(),
    coalesced: 0,
    emitTimer: null,
    loop: Promise.resolve(),
    unregisterStopHook: () => {}
  }
  rt.unregisterStopHook = registerLeaderStopHook(() => stopMirakcSseSubscriber())
  current = rt
  rt.loop = runLoop(rt).catch((err) => sseLogger.error({ errorName: errName(err) }, 'mirakc sse loop crashed'))
  sseLogger.info('mirakc sse subscriber started')
}

/** Stop reconnecting, drop pending debounces, and await the connection loop + in-flight syncs. */
export async function stopMirakcSseSubscriber(): Promise<void> {
  const rt = current
  if (!rt) return
  current = null
  rt.stopped = true
  rt.unregisterStopHook()
  rt.abort.abort()
  for (const t of rt.serviceTimers.values()) clearTimeout(t)
  rt.serviceTimers.clear()
  rt.queue.length = 0
  if (rt.emitTimer) clearTimeout(rt.emitTimer)
  rt.emitTimer = null
  await rt.loop
  while (rt.running.size > 0) await Promise.allSettled([...rt.running])
}

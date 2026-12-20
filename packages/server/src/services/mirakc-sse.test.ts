import { afterEach, describe, expect, test } from 'bun:test'
import {
  backoffDelayMs,
  MAX_FRAME_BYTES,
  SseFrameTooLargeError,
  SseParser,
  startMirakcSseSubscriber,
  stopMirakcSseSubscriber
} from '@server/services/mirakc-sse'

const enc = new TextEncoder()
const parseAll = (chunks: Array<string | Uint8Array>) => {
  const p = new SseParser()
  const out = chunks.flatMap((c) => p.feed(typeof c === 'string' ? enc.encode(c) : c))
  return { out, p }
}

describe('SseParser (WHATWG framing)', () => {
  test('dispatches only on a blank line and strips exactly one leading space', () => {
    const { out } = parseAll(['event: epg.programs-updated\ndata:  {"a":1}\n\n'])
    expect(out).toEqual([{ event: 'epg.programs-updated', data: ' {"a":1}' }])
  })

  test('strips a single leading UTF-8 BOM only', () => {
    const { out } = parseAll([Uint8Array.from([0xef, 0xbb, 0xbf]), 'data: x\n\n'])
    expect(out).toEqual([{ event: 'message', data: 'x' }])
  })

  test('handles \\r, \\r\\n and \\n line endings, including \\r\\n split across chunks', () => {
    expect(parseAll(['data: a\r\rdata: b\r\n\r\ndata: c\n\n']).out.map((m) => m.data)).toEqual(['a', 'b', 'c'])
    expect(parseAll(['data: a\r', '\ndata: b\r', '\n\r', '\n']).out).toEqual([{ event: 'message', data: 'a\nb' }])
  })

  test('multi-line data is joined with \\n; comments and unknown fields are ignored', () => {
    const { out } = parseAll([': ping\nid: 7\ndata: l1\ndata: l2\n\n'])
    expect(out).toEqual([{ event: 'message', data: 'l1\nl2' }])
  })

  test('blank line without data does not dispatch and resets the event type', () => {
    const { out } = parseAll(['event: custom\n\ndata: z\n\n'])
    expect(out).toEqual([{ event: 'message', data: 'z' }])
  })

  test('multi-byte UTF-8 split across chunks decodes correctly', () => {
    const bytes = enc.encode('data: 録画\n\n')
    const { out } = parseAll([bytes.slice(0, 8), bytes.slice(8)])
    expect(out).toEqual([{ event: 'message', data: '録画' }])
  })

  test('retry: updates the reconnect delay (digits only, clamped 1s..60s)', () => {
    expect(parseAll(['retry: 5000\n']).p.retryMs).toBe(5000)
    expect(parseAll(['retry: 10\n']).p.retryMs).toBe(1000)
    expect(parseAll(['retry: 999999\n']).p.retryMs).toBe(60_000)
    expect(parseAll(['retry: 12x\n']).p.retryMs).toBeNull()
  })

  test('EOF discards an incomplete frame', () => {
    const { out, p } = parseAll(['data: partial\n'])
    expect(out).toEqual([])
    p.end()
    expect(p.feed(enc.encode('\n'))).toEqual([])
  })

  test('a frame larger than 1 MiB throws SseFrameTooLargeError', () => {
    const p = new SseParser()
    const line = `data: ${'x'.repeat(65_536)}\n`
    expect(() => {
      for (let i = 0; i < MAX_FRAME_BYTES / 65_536 + 2; i++) p.feed(enc.encode(line))
    }).toThrow(SseFrameTooLargeError)
    expect(() => new SseParser().feed(enc.encode('x'.repeat(MAX_FRAME_BYTES + 1)))).toThrow(SseFrameTooLargeError)
  })
})

describe('backoffDelayMs', () => {
  test('doubles up to 64x/60s with 50-100% jitter', () => {
    expect(backoffDelayMs(0, 1000, () => 1)).toBe(1000)
    expect(backoffDelayMs(0, 1000, () => 0)).toBe(500)
    expect(backoffDelayMs(3, 1000, () => 1)).toBe(8000)
    expect(backoffDelayMs(20, 1000, () => 1)).toBe(60_000)
  })
})

// ---------------------------------------------------------------------------
// Subscriber
// ---------------------------------------------------------------------------

type Step = { status?: number; type?: string; chunks?: string[]; hang?: boolean }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function sseResponse(step: Step, signal: AbortSignal): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      for (const chunk of step.chunks ?? []) c.enqueue(enc.encode(chunk))
      if (step.hang) await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }))
      try {
        c.close()
      } catch {}
    },
    cancel() {}
  })
  return new Response(body, {
    status: step.status ?? 200,
    headers: { 'Content-Type': step.type ?? 'text/event-stream; charset=utf-8' }
  })
}

function harness(steps: Step[], extra: Record<string, unknown> = {}) {
  const calls = { fetch: 0, sync: [] as number[], synced: [] as number[], matcher: 0 }
  startMirakcSseSubscriber({
    url: 'http://mirakc.test/events',
    fetchFn: async (_url, init) => {
      const step = steps[Math.min(calls.fetch++, steps.length - 1)] as Step
      if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      return sseResponse(step, init.signal as AbortSignal)
    },
    syncService: async (id) => {
      calls.sync.push(id)
      return { upserted: 3 }
    },
    runMatcher: async () => {
      calls.matcher += 1
    },
    emitSynced: (n) => calls.synced.push(n),
    isLeaderHeld: () => true,
    getGeneration: () => 1,
    random: () => 0,
    serviceDebounceMs: 10,
    emitDebounceMs: 30,
    baseRetryMs: 1000,
    ...extra
  })
  return calls
}

const programsUpdated = (id: unknown) => `event: epg.programs-updated\ndata: {"serviceId":${id}}\n\n`

afterEach(async () => {
  await stopMirakcSseSubscriber()
})

describe('mirakc SSE subscriber', () => {
  test('debounces per service, coalesces one epg-synced + one rule matcher pass', async () => {
    const calls = harness([
      {
        chunks: [
          programsUpdated(100),
          programsUpdated(100),
          programsUpdated(200),
          programsUpdated('bad'),
          programsUpdated(-1)
        ],
        hang: true
      }
    ])
    await sleep(200)
    expect([...calls.sync].sort()).toEqual([100, 200])
    expect(calls.synced).toEqual([6])
    expect(calls.matcher).toBe(1)
  })

  test('HTTP 204 stops reconnecting permanently', async () => {
    const calls = harness([{ status: 204 }, { chunks: [programsUpdated(1)] }], { baseRetryMs: 1 })
    await sleep(100)
    expect(calls.fetch).toBe(1)
    expect(calls.sync).toEqual([])
  })

  test('a non-event-stream content type is not parsed and triggers a backoff reconnect', async () => {
    const calls = harness([{ type: 'application/json', chunks: [programsUpdated(1)] }], { baseRetryMs: 1000 })
    await sleep(100)
    expect(calls.fetch).toBe(1) // 500ms jittered backoff has not elapsed yet
    expect(calls.sync).toEqual([])
  })

  test('the media type must be exactly text/event-stream (parameters and case allowed)', async () => {
    for (const type of ['text/event-stream-extra', 'text/event-streamx; charset=utf-8', 'xtext/event-stream']) {
      const calls = harness([{ type, chunks: [programsUpdated(1)] }], { baseRetryMs: 1000 })
      await sleep(60)
      expect(calls.sync).toEqual([])
      await stopMirakcSseSubscriber()
    }
    const ok = harness([{ type: ' Text/Event-Stream ; charset=UTF-8', chunks: [programsUpdated(5)], hang: true }])
    await sleep(60)
    expect(ok.sync).toEqual([5])
  })

  test('an incomplete trailing frame at EOF is discarded and the stream reconnects', async () => {
    const calls = harness(
      [{ chunks: ['event: epg.programs-updated\ndata: {"serviceId":5}\n'] }, { chunks: [], hang: true }],
      { random: () => 0 }
    )
    await sleep(700) // jittered delay = 500ms
    expect(calls.fetch).toBe(2)
    expect(calls.sync).toEqual([])
  })

  test('the read-idle watchdog aborts a silent connection and reconnects', async () => {
    const calls = harness([{ hang: true }], { idleTimeoutMs: 30, baseRetryMs: 1, random: () => 0 })
    await sleep(300)
    expect(calls.fetch).toBeGreaterThanOrEqual(2)
  })

  test('backoff resets only after a sustained healthy connection', async () => {
    const opts = { idleTimeoutMs: 15, baseRetryMs: 20, random: () => 1 }
    const healthy = harness([{ hang: true }], { ...opts, healthyAfterMs: 5 })
    await sleep(400)
    await stopMirakcSseSubscriber()
    const unhealthy = harness([{ hang: true }], { ...opts, healthyAfterMs: 60_000 })
    await sleep(400)
    // Reset keeps the delay at ~20ms; without it the delay doubles each attempt (20, 40, 80, 160, ...).
    expect(healthy.fetch).toBeGreaterThan(unhealthy.fetch + 2)
  })

  test('stop awaits in-flight service syncs before resolving', async () => {
    let finished = false
    const calls = harness([{ chunks: [programsUpdated(9)], hang: true }], {
      syncService: async () => {
        await sleep(80)
        finished = true
        return { upserted: 1 }
      }
    })
    await sleep(40)
    await stopMirakcSseSubscriber()
    expect(finished).toBe(true)
    await sleep(80)
    expect(calls.synced).toEqual([]) // no emission after stop
    expect(calls.matcher).toBe(0)
  })

  test('does not start without the leader lock', async () => {
    let fetched = 0
    startMirakcSseSubscriber({
      isLeaderHeld: () => false,
      fetchFn: async () => {
        fetched++
        return new Response(null, { status: 204 })
      }
    })
    await sleep(20)
    expect(fetched).toBe(0)
  })
})

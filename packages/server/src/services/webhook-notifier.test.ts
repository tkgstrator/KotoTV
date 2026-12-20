import { afterEach, describe, expect, test } from 'bun:test'
import type { DeliveredWebhookEvent } from '@server/services/recording-types'
import { emitWebhook } from '@server/services/webhook-bus'
import { detectFormat, formatPayload, safeOrigin, sanitizeError } from '@server/services/webhook-formatters'
import {
  BREAKER_THRESHOLD,
  initWebhookNotifier,
  MAX_ENDPOINT_QUEUE,
  parseRetryAfterMs,
  stopWebhookNotifier
} from '@server/services/webhook-notifier'
import { type PostPinnedOptions, type PostPinnedResult, WebhookBlockedError } from '@server/services/webhook-ssrf'

const SECRET_URL = 'https://hooks.example.com/services/T000/B000/SECRETTOKEN'

// ---------------------------------------------------------------------------
// Formatters + redaction
// ---------------------------------------------------------------------------

const completed: DeliveredWebhookEvent = {
  event: 'recording_completed',
  timestamp: '2026-12-20T10:00:00.000Z',
  data: {
    recordingId: 'r1',
    scheduleId: 's1',
    channelId: '1',
    title: 'News <b>@everyone</b>',
    startedAt: 'a',
    endedAt: 'b',
    durationSec: 3725,
    sizeBytes: 5 * 1024 ** 3,
    isPartial: false,
    warningReason: 'ts_drops',
    dropCount: 12,
    errorCount: 1,
    scrambleCount: 0
  }
}
const mkEvent = (n = 0): DeliveredWebhookEvent => ({
  event: 'recording_failed',
  timestamp: '2026-12-20T10:00:00.000Z',
  data: { recordingId: null, scheduleId: `s${n}`, channelId: '1', title: `t${n}`, reason: 'boom' }
})

describe('formatters', () => {
  test('detects Discord, Slack and generic endpoints', () => {
    expect(detectFormat(new URL('https://discord.com/api/webhooks/1/abc'))).toBe('discord')
    expect(detectFormat(new URL('https://discordapp.com/api/webhooks/1/abc'))).toBe('discord')
    expect(detectFormat(new URL('https://canary.discord.com/api/webhooks/1/abc'))).toBe('discord')
    expect(detectFormat(new URL('https://discord.com/other'))).toBe('generic')
    expect(detectFormat(new URL('https://hooks.slack.com/services/T/B/x'))).toBe('slack')
    expect(detectFormat(new URL('https://example.com/hook'))).toBe('generic')
  })

  test('Discord embed carries color, counters and warning, with mentions disabled', () => {
    const p = formatPayload('discord', completed) as {
      allowed_mentions: { parse: string[] }
      embeds: Array<{ color: number; fields: Array<{ name: string; value: string }> }>
    }
    expect(p.allowed_mentions.parse).toEqual([])
    expect(p.embeds[0]?.color).toBe(0xf39c12) // amber: warningReason set
    const byName = Object.fromEntries((p.embeds[0]?.fields ?? []).map((f) => [f.name, f.value]))
    expect(byName.Drops).toBe('12')
    expect(byName.Warning).toBe('ts_drops')
    expect(byName.Size).toBe('5.0 GiB')
    expect(byName.Duration).toBe('1h 2m 5s')
  })

  test('Slack payload has text + header/section blocks and escapes mrkdwn', () => {
    const p = formatPayload('slack', completed) as {
      text: string
      blocks: Array<{ type: string; fields?: Array<{ text: string }> }>
    }
    expect(p.text).toContain('Recording completed')
    expect(p.blocks.map((b) => b.type)).toEqual(['header', 'section'])
    expect(p.blocks[1]?.fields?.[0]?.text).toContain('&lt;b&gt;')
  })

  test('generic JSON is { event, timestamp, source, data } for all 7 events', () => {
    expect(formatPayload('generic', completed)).toEqual({
      event: 'recording_completed',
      timestamp: completed.timestamp,
      source: 'kototv',
      data: completed.data
    })
    const events: DeliveredWebhookEvent[] = [
      completed,
      mkEvent(),
      {
        event: 'recording_started',
        timestamp: 't',
        data: { recordingId: null, scheduleId: 's', channelId: '1', title: 'x', startedAt: 'a', endAt: 'b' }
      },
      {
        event: 'tuner_conflict',
        timestamp: 't',
        data: { cause: 'rule_matcher', demoted: [{ scheduleId: 's', channelId: '1', title: 'x', startAt: 'a' }] }
      },
      { event: 'disk_low', timestamp: 't', data: { dir: '/rec', freeBytes: 1, requiredBytes: 2 } },
      {
        event: 'encode_completed',
        timestamp: 't',
        data: {
          jobId: 'j',
          recordingId: 'r',
          title: 'x',
          profileId: null,
          profileName: null,
          originalSizeBytes: 2,
          encodedSizeBytes: 1
        }
      },
      {
        event: 'encode_failed',
        timestamp: 't',
        data: { jobId: 'j', recordingId: 'r', title: 'x', profileId: null, profileName: null, errorReason: 'e' }
      }
    ]
    for (const e of events) {
      for (const f of ['discord', 'slack', 'generic'] as const)
        expect(() => JSON.stringify(formatPayload(f, e))).not.toThrow()
    }
  })

  test('redaction helpers expose only origin and error name/code', () => {
    expect(safeOrigin(SECRET_URL)).toBe('https://hooks.example.com')
    expect(safeOrigin('garbage')).toBe('(invalid)')
    const err = Object.assign(new Error(`connect to ${SECRET_URL} failed`), { code: 'ECONNREFUSED' })
    expect(sanitizeError(err)).toEqual({ errorName: 'Error', errorCode: 'ECONNREFUSED' })
  })
})

// ---------------------------------------------------------------------------
// Notifier: retry, 429, circuit breaker, overflow, redaction
// ---------------------------------------------------------------------------

type PostCall = PostPinnedOptions
function setup(
  respond: (call: PostCall, n: number) => PostPinnedResult | Error | Promise<PostPinnedResult | Error>,
  extra: { urls?: string[]; events?: ReadonlySet<string> | '*'; now?: () => number } = {}
) {
  const calls: PostCall[] = []
  const sleeps: number[] = []
  const logs: Array<Record<string, unknown> & { msg: string }> = []
  initWebhookNotifier({
    urls: extra.urls ?? [SECRET_URL],
    events: extra.events ?? '*',
    allowPrivateNetworks: false,
    ...(extra.now ? { now: extra.now } : {}),
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    post: async (opts) => {
      calls.push(opts)
      const r = await respond(opts, calls.length)
      if (r instanceof Error) throw r
      return r
    },
    log: {
      info: (o, msg) => logs.push({ ...o, msg }),
      warn: (o, msg) => logs.push({ ...o, msg })
    }
  })
  return { calls, sleeps, logs }
}
const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms))
const ok: PostPinnedResult = { status: 204, retryAfter: null }
const netErr = Object.assign(new Error(`getaddrinfo ${SECRET_URL}`), { name: 'FetchError', code: 'ECONNRESET' })

afterEach(async () => {
  await stopWebhookNotifier(50)
})

describe('webhook notifier', () => {
  test('delivers formatted events and honours the event allowlist', async () => {
    const { calls } = setup(() => ok, { events: new Set(['recording_failed']) })
    emitWebhook({ event: 'disk_low', data: { dir: '/rec', freeBytes: 1, requiredBytes: 2 } })
    emitWebhook(mkEvent(1))
    await settle()
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0]?.body ?? '{}').event).toBe('recording_failed')
  })

  test('retries network errors and 5xx up to 3 attempts with 1s/4s delays; does not retry 4xx', async () => {
    const a = setup((_c, n) => (n === 1 ? netErr : n === 2 ? { status: 503, retryAfter: null } : ok))
    emitWebhook(mkEvent())
    await settle()
    expect(a.calls).toHaveLength(3)
    expect(a.sleeps).toEqual([1000, 4000])
    await stopWebhookNotifier(50)

    const b = setup(() => ({ status: 404, retryAfter: null }))
    emitWebhook(mkEvent())
    await settle()
    expect(b.calls).toHaveLength(1)
    await stopWebhookNotifier(50)

    const c = setup(() => ({ status: 302, retryAfter: null }))
    emitWebhook(mkEvent())
    await settle()
    expect(c.calls).toHaveLength(1)
  })

  test('429 honours numeric Retry-After capped at 15s', async () => {
    expect(parseRetryAfterMs('3')).toBe(3000)
    expect(parseRetryAfterMs('999')).toBe(15_000)
    expect(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:00 GMT')).toBeNull()
    const { sleeps } = setup((_c, n) => (n === 1 ? { status: 429, retryAfter: '2' } : ok))
    emitWebhook(mkEvent())
    await settle()
    expect(sleeps).toEqual([2000])
  })

  test('SSRF rejections fail immediately without retry', async () => {
    const { calls } = setup(() => new WebhookBlockedError('blocked_ip'))
    emitWebhook(mkEvent())
    await settle()
    expect(calls).toHaveLength(1)
  })

  test('logs only endpointId/origin and sanitized error codes - never URL, token or error message', async () => {
    const { logs } = setup(() => netErr)
    emitWebhook(mkEvent())
    await settle()
    expect(logs.length).toBeGreaterThan(0)
    const text = JSON.stringify(logs)
    expect(text).not.toContain('SECRETTOKEN')
    expect(text).not.toContain('/services/')
    expect(text).not.toContain('getaddrinfo')
    expect(
      logs.some(
        (l) => l.endpointId === 'ep-1' && l.origin === 'https://hooks.example.com' && l.errorCode === 'ECONNRESET'
      )
    ).toBe(true)
  })

  test('circuit breaker: 5 exhausted deliveries open it, cooldown drops events, single half-open probe', async () => {
    let t = 1_000_000
    let fail = true
    const { calls } = setup(() => (fail ? { status: 500, retryAfter: null } : ok), { now: () => t })
    for (let i = 0; i < BREAKER_THRESHOLD; i++) emitWebhook(mkEvent(i))
    await settle(60)
    expect(calls).toHaveLength(BREAKER_THRESHOLD * 3)

    emitWebhook(mkEvent(100)) // circuit open: dropped without a request
    await settle()
    expect(calls).toHaveLength(BREAKER_THRESHOLD * 3)

    t += 60_000 // cooldown elapsed -> half-open, exactly one probe attempt
    emitWebhook(mkEvent(101))
    await settle()
    expect(calls).toHaveLength(BREAKER_THRESHOLD * 3 + 1)

    t += 60_000 // failed probe doubled the cooldown to 120s: still open
    emitWebhook(mkEvent(102))
    await settle()
    expect(calls).toHaveLength(BREAKER_THRESHOLD * 3 + 1)

    t += 60_000 // 120s elapsed: probe succeeds -> closed (full retry budget again)
    fail = false
    emitWebhook(mkEvent(103))
    emitWebhook(mkEvent(104))
    await settle()
    expect(calls).toHaveLength(BREAKER_THRESHOLD * 3 + 3)
  })

  test('bounded queue drops the oldest events on overflow', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((r) => {
      release = r
    })
    const titles: string[] = []
    setup(async (call) => {
      titles.push(JSON.parse(call.body).data.title)
      await gate
      return ok
    })
    const total = MAX_ENDPOINT_QUEUE + 10
    for (let i = 0; i < total; i++) emitWebhook(mkEvent(i)) // t0 in flight, t1..t109 queued (cap 100)
    release?.()
    await settle(100)
    expect(titles).toHaveLength(1 + MAX_ENDPOINT_QUEUE)
    expect(titles[0]).toBe('t0')
    expect(titles[1]).toBe('t10') // t1..t9 dropped
    expect(titles.at(-1)).toBe(`t${total - 1}`)
  })

  test('disk_low is rate-limited to 1 / 15min per directory', async () => {
    let t = 0
    const { calls } = setup(() => ok, { now: () => t })
    const disk = (dir: string) => emitWebhook({ event: 'disk_low', data: { dir, freeBytes: 1, requiredBytes: 2 } })
    disk('/a')
    disk('/a')
    disk('/b')
    await settle()
    expect(calls).toHaveLength(2)
    t += 15 * 60_000
    disk('/a')
    await settle()
    expect(calls).toHaveLength(3)
  })

  test('invalid endpoints are disabled with a redacted log; stop is safe when idle', async () => {
    const { calls, logs } = setup(() => ok, { urls: ['http://169.254.169.254/latest?token=SECRETTOKEN'] })
    emitWebhook(mkEvent())
    await settle()
    expect(calls).toHaveLength(0)
    expect(JSON.stringify(logs)).not.toContain('SECRETTOKEN')
    await stopWebhookNotifier(10)
    await stopWebhookNotifier(10)
  })
})

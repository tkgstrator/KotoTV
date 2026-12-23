import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { EnvSchema, env } from '@server/lib/config'
import { EmailOtpDeliveryError, emailOtpConfigured, sendEmailOtp } from '@server/services/email-otp-mail'
import { EMAIL_OTP_LOGO, renderEmailOtpHtml } from '@server/services/email-otp-template'

const ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
const TOKEN = 'test-token-SECRET-0123456789'
const HMAC_KEY = 'ab'.repeat(32)
const EMAIL = 'family@example.com'
const CODE = '042917'

const KEYS = ['EMAIL_OTP_CF_ACCOUNT_ID', 'EMAIL_OTP_CF_API_TOKEN', 'EMAIL_OTP_HMAC_KEY', 'EMAIL_OTP_FROM'] as const
const original = Object.fromEntries(KEYS.map((k) => [k, env[k]]))

const accepted = (result: Record<string, unknown> = {}) =>
  Response.json({
    success: true,
    errors: [],
    messages: [],
    result: { message_id: '<x@qleap.jp>', delivered: [EMAIL], queued: [], permanent_bounces: [], ...result }
  })

const fetchSpy = spyOn(globalThis, 'fetch')
const respondWith = (fn: (init: RequestInit) => Response | Promise<Response>) =>
  fetchSpy.mockImplementation((async (_url: unknown, init?: RequestInit) => fn(init ?? {})) as unknown as typeof fetch)

async function failure(promise: Promise<void>): Promise<EmailOtpDeliveryError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  )
  expect(err).toBeInstanceOf(EmailOtpDeliveryError)
  const typed = err as EmailOtpDeliveryError
  const dump = `${typed.message} ${typed.stack} ${JSON.stringify(typed)} ${Bun.inspect(typed)} ${String(typed.cause)}`
  for (const secret of [TOKEN, HMAC_KEY, ACCOUNT_ID, EMAIL, CODE]) expect(dump).not.toContain(secret)
  return typed
}

beforeEach(() => {
  fetchSpy.mockReset()
  respondWith(() => {
    throw new Error('unexpected fetch')
  })
  Object.assign(env, {
    EMAIL_OTP_CF_ACCOUNT_ID: ACCOUNT_ID,
    EMAIL_OTP_CF_API_TOKEN: TOKEN,
    EMAIL_OTP_HMAC_KEY: HMAC_KEY,
    EMAIL_OTP_FROM: 'noreply@qleap.jp'
  })
})

afterEach(() => {
  Object.assign(env, original)
})

// Bun shares globalThis between test files in one run.
afterAll(() => {
  fetchSpy.mockRestore()
})

describe('configuration', () => {
  const parse = (extra: Record<string, string>) =>
    EnvSchema.safeParse({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db', ...extra })
  const full = {
    EMAIL_OTP_CF_ACCOUNT_ID: ACCOUNT_ID,
    EMAIL_OTP_CF_API_TOKEN: TOKEN,
    EMAIL_OTP_HMAC_KEY: HMAC_KEY
  }

  test('is disabled by default, including empty strings passed by compose', () => {
    for (const extra of [
      {},
      { EMAIL_OTP_CF_ACCOUNT_ID: '', EMAIL_OTP_CF_API_TOKEN: '', EMAIL_OTP_HMAC_KEY: '', EMAIL_OTP_FROM: '' }
    ]) {
      const parsed = parse(extra)
      expect(parsed.success).toBe(true)
      expect(parsed.data?.EMAIL_OTP_CF_API_TOKEN).toBeUndefined()
      expect(parsed.data?.EMAIL_OTP_FROM).toBe('noreply@qleap.jp')
    }
  })

  test('accepts a complete set with hex, base64 and base64url keys', () => {
    const bytes = Buffer.alloc(32, 0xfb)
    for (const encoding of ['hex', 'base64', 'base64url'] as const) {
      expect(parse({ ...full, EMAIL_OTP_HMAC_KEY: bytes.toString(encoding) }).success).toBe(true)
    }
  })

  test('rejects every partial set and names only the missing keys', () => {
    for (const missing of Object.keys(full)) {
      const parsed = parse({ ...full, [missing]: '' })
      expect(parsed.success).toBe(false)
      expect(parsed.error?.issues.map((i) => i.path.join('.'))).toEqual([missing])
    }
  })

  test('rejects malformed values without echoing them', () => {
    const invalid = {
      EMAIL_OTP_CF_ACCOUNT_ID: '../../accounts/SECRETVALUE',
      EMAIL_OTP_CF_API_TOKEN: 'SECRETVALUE with whitespace\n',
      EMAIL_OTP_HMAC_KEY: 'SECRETVALUE',
      EMAIL_OTP_FROM: 'SECRETVALUE'
    }
    for (const [key, value] of Object.entries(invalid)) {
      const parsed = parse({ ...full, [key]: value })
      expect(parsed.success).toBe(false)
      expect(JSON.stringify(parsed.error?.issues)).not.toContain('SECRETVALUE')
    }
    // 32 hex characters are only 16 bytes.
    expect(parse({ ...full, EMAIL_OTP_HMAC_KEY: 'ab'.repeat(16) }).success).toBe(false)
  })

  test('emailOtpConfigured requires all three credentials', () => {
    expect(emailOtpConfigured()).toBe(true)
    for (const key of KEYS.slice(0, 3)) {
      const saved = env[key]
      Object.assign(env, { [key]: undefined })
      expect(emailOtpConfigured()).toBe(false)
      Object.assign(env, { [key]: saved })
    }
  })
})

describe('sendEmailOtp', () => {
  test('posts a Japanese text and HTML message to the fixed Cloudflare endpoint', async () => {
    respondWith(() => accepted())
    await sendEmailOtp(EMAIL, CODE)

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/email/sending/send`)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)

    const body = JSON.parse(String(init.body))
    expect(Object.keys(body).sort()).toEqual(['attachments', 'from', 'html', 'subject', 'text', 'to'])
    expect(body.from).toEqual({ address: 'noreply@qleap.jp', name: 'KotoTV' })
    expect(body.to).toBe(EMAIL)
    expect(body.subject).not.toContain(CODE)
    expect(body.text).toContain(CODE)
    expect(body.text).toContain('5 分間')
    expect(body.text).toContain('誰にも教えないでください')
    expect(body.text).not.toMatch(/https?:/)
    expect(body.html).toBe(renderEmailOtpHtml(CODE))
    expect(body.attachments).toEqual([{ ...EMAIL_OTP_LOGO }])
  })

  test('treats a queued message as accepted', async () => {
    respondWith(() => accepted({ delivered: [], queued: [EMAIL] }))
    await expect(sendEmailOtp(EMAIL, CODE)).resolves.toBeUndefined()
  })

  test('matches the reported recipient case-insensitively', async () => {
    respondWith(() => accepted({ delivered: ['Family@Example.com'] }))
    await expect(sendEmailOtp(EMAIL, CODE)).resolves.toBeUndefined()
  })

  test('rejects a success response that does not list the recipient as delivered or queued', async () => {
    const results: unknown[] = [
      {},
      { delivered: [], queued: [], permanent_bounces: [], suppressed_recipients: [] },
      { delivered: [EMAIL] },
      { queued: [EMAIL] },
      { delivered: EMAIL, queued: [] },
      { delivered: [null], queued: [] },
      { delivered: ['someone-else@example.com'], queued: [] },
      { delivered: [], queued: [`x${EMAIL}`] }
    ]
    for (const result of results) {
      respondWith(() => Response.json({ success: true, errors: [], messages: [], result }))
      const err = await failure(sendEmailOtp(EMAIL, CODE))
      expect(err).toMatchObject({ reason: 'invalid_response', status: 200 })
    }
  })

  test('does not call the API when unconfigured or given invalid input', async () => {
    for (const [email, code] of [
      ['a@example.com,b@example.com', CODE],
      ['a@example.com\r\nBcc: b@example.com', CODE],
      ['not-an-email', CODE],
      [EMAIL, '12345'],
      [EMAIL, '12345a'],
      [EMAIL, '１２３４５６']
    ] as const) {
      expect((await failure(sendEmailOtp(email, code))).reason).toBe('invalid_input')
    }
    env.EMAIL_OTP_HMAC_KEY = undefined
    expect((await failure(sendEmailOtp(EMAIL, CODE))).reason).toBe('not_configured')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('reports only the status and numeric codes of an API error', async () => {
    respondWith(() =>
      Response.json(
        { success: false, result: null, errors: [{ code: 10102, message: `${EMAIL} ${TOKEN}` }, { code: null }] },
        { status: 403 }
      )
    )
    const err = await failure(sendEmailOtp(EMAIL, CODE))
    expect(err.message).toBe('Email OTP delivery failed (http_error status=403 codes=10102)')
  })

  test('does not follow redirects', async () => {
    respondWith(() => new Response(null, { status: 307, headers: { location: 'https://evil.example/' } }))
    const err = await failure(sendEmailOtp(EMAIL, CODE))
    expect(err).toMatchObject({ reason: 'http_error', status: 307 })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  test('rejects unusable 200 responses, bounces and suppressed recipients', async () => {
    const cases: Array<[() => Response, string]> = [
      [() => new Response(`<html>${CODE}</html>`), 'invalid_response'],
      [() => Response.json({ success: false, errors: [], result: null }), 'invalid_response'],
      [() => accepted({ delivered: [], permanent_bounces: [EMAIL] }), 'rejected'],
      [() => accepted({ delivered: [], suppressed_recipients: [EMAIL] }), 'rejected']
    ]
    for (const [response, reason] of cases) {
      respondWith(response)
      expect((await failure(sendEmailOtp(EMAIL, CODE))).reason).toBe(reason as never)
    }
  })

  test('sanitizes network errors and does not retry', async () => {
    respondWith(() => {
      throw new Error(`connect failed: ${TOKEN} ${EMAIL} ${CODE}`)
    })
    expect((await failure(sendEmailOtp(EMAIL, CODE))).reason).toBe('network_error')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  test('aborts a stalled request after the timeout', async () => {
    const controller = new AbortController()
    const timeoutSpy = spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    try {
      respondWith(
        (init) =>
          new Promise<Response>((_, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')))
          })
      )
      const pending = failure(sendEmailOtp(EMAIL, CODE))
      controller.abort()
      expect((await pending).reason).toBe('timeout')
      expect(timeoutSpy).toHaveBeenCalledWith(10_000)
    } finally {
      timeoutSpy.mockRestore()
    }
  })
})

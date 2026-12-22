// Delivers sign-in codes through the Cloudflare Email Sending REST API.
// Nothing here logs, and EmailOtpDeliveryError never carries the recipient, the code, the API token
// or any upstream text, so callers can log the error as is.

import { env } from '@server/lib/config'
import { EMAIL_OTP_LOGO, renderEmailOtpHtml } from '@server/services/email-otp-template'
import { z } from 'zod'

const API_ORIGIN = 'https://api.cloudflare.com'
const SENDER_NAME = 'KotoTV'
const SEND_TIMEOUT_MS = 10_000

export type EmailOtpFailureReason =
  | 'not_configured'
  | 'invalid_input'
  | 'timeout'
  | 'network_error'
  | 'http_error'
  | 'invalid_response'
  | 'rejected'

export class EmailOtpDeliveryError extends Error {
  constructor(
    readonly reason: EmailOtpFailureReason,
    readonly status?: number,
    /** Numeric Cloudflare error codes only; upstream messages may quote the recipient. */
    readonly upstreamCodes: readonly number[] = []
  ) {
    const details = [
      reason,
      ...(status === undefined ? [] : [`status=${status}`]),
      ...(upstreamCodes.length === 0 ? [] : [`codes=${upstreamCodes.join(',')}`])
    ]
    super(`Email OTP delivery failed (${details.join(' ')})`)
    this.name = 'EmailOtpDeliveryError'
  }
}

const RecipientSchema = z.string().max(254).email()
const CodeSchema = z.string().regex(/^[0-9]{6}$/)

const SendSuccessSchema = z.object({
  success: z.literal(true),
  result: z.object({
    // Required: without them a 200 says nothing about whether the message was accepted.
    delivered: z.array(z.string()),
    queued: z.array(z.string()),
    permanent_bounces: z.array(z.unknown()).default([]),
    suppressed_recipients: z.array(z.unknown()).default([])
  })
})

const SendFailureSchema = z.object({
  errors: z.array(z.object({ code: z.number().int().nullish() }))
})

/** True only when every credential needed to issue and deliver a code is present. */
export function emailOtpConfigured(): boolean {
  return Boolean(env.EMAIL_OTP_CF_ACCOUNT_ID && env.EMAIL_OTP_CF_API_TOKEN && env.EMAIL_OTP_HMAC_KEY)
}

function buildMessage(email: string, code: string) {
  return {
    from: { address: env.EMAIL_OTP_FROM, name: SENDER_NAME },
    to: email,
    // The code stays out of the subject: subjects show up in notifications and Cloudflare's activity log.
    subject: '【KotoTV】ログインコードのお知らせ',
    // Always sent next to the HTML part, for clients that do not render HTML.
    text: [
      'KotoTV のログインコードです。',
      '',
      code,
      '',
      'このコードの有効期限は 5 分間です。',
      'コードは誰にも教えないでください。',
      '',
      'お心当たりがない場合は、このメールを破棄してください。',
      'このメールは送信専用です。ご返信いただいてもお答えできません。'
    ].join('\n'),
    html: renderEmailOtpHtml(code),
    attachments: [EMAIL_OTP_LOGO]
  }
}

function upstreamCodes(body: unknown): number[] {
  const parsed = SendFailureSchema.safeParse(body)
  if (!parsed.success) return []
  return parsed.data.errors.flatMap(({ code }) => (typeof code === 'number' ? [code] : []))
}

/**
 * Send a 6-digit sign-in code. Resolves once Cloudflare lists the recipient as delivered or queued
 * and rejects with a sanitized EmailOtpDeliveryError otherwise. Never retries: a timed-out request may
 * still have been sent, so a retry could deliver the code twice.
 */
export async function sendEmailOtp(email: string, code: string): Promise<void> {
  const accountId = env.EMAIL_OTP_CF_ACCOUNT_ID
  const token = env.EMAIL_OTP_CF_API_TOKEN
  if (!emailOtpConfigured() || !accountId || !token) throw new EmailOtpDeliveryError('not_configured')
  if (!RecipientSchema.safeParse(email).success || !CodeSchema.safeParse(code).success) {
    throw new EmailOtpDeliveryError('invalid_input')
  }

  // Covers reading the body as well as waiting for the headers.
  const signal = AbortSignal.timeout(SEND_TIMEOUT_MS)
  let status: number
  let ok: boolean
  let raw: string
  try {
    const res = await fetch(`${API_ORIGIN}/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildMessage(email, code)),
      // A 3xx comes back as a non-ok response instead of replaying the token and code elsewhere.
      redirect: 'manual',
      signal
    })
    status = res.status
    ok = res.ok
    raw = await res.text()
  } catch {
    // The original error is dropped on purpose: it can include request details.
    throw new EmailOtpDeliveryError(signal.aborted ? 'timeout' : 'network_error')
  }

  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    body = undefined
  }
  if (!ok) throw new EmailOtpDeliveryError('http_error', status, upstreamCodes(body))

  const parsed = SendSuccessSchema.safeParse(body)
  if (!parsed.success) throw new EmailOtpDeliveryError('invalid_response', status, upstreamCodes(body))
  // A 200 can still report that the only recipient bounced or is on the suppression list.
  const { delivered, queued, permanent_bounces, suppressed_recipients } = parsed.data.result
  if (permanent_bounces.length > 0 || suppressed_recipients.length > 0) {
    throw new EmailOtpDeliveryError('rejected', status)
  }
  // Case-insensitive, because the API may normalize the address it reports back.
  const recipient = email.toLowerCase()
  if (![...delivered, ...queued].some((address) => address.toLowerCase() === recipient)) {
    throw new EmailOtpDeliveryError('invalid_response', status)
  }
}

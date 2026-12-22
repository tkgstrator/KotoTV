import { createHmac } from 'node:crypto'
import { env } from '@server/lib/config'
import { describeDbError, withSanitizedDbErrors } from '@server/lib/db-errors'
import { logger as rootLogger } from '@server/lib/logger'
import {
  canProvisionMembers,
  createSessionCredentials,
  generateOpaqueToken,
  generateSixDigitCode,
  hashSecret,
  isAuthEnforced,
  safeEqualString
} from '@server/services/auth-service'
import type { UserRecord, UserSessionRecord } from '@server/services/auth-store'
import { EmailOtpDeliveryError, emailOtpConfigured, sendEmailOtp } from '@server/services/email-otp-mail'
import {
  createChallenge,
  type OtpSubject,
  RESEND_COOLDOWN_SEC,
  redeemChallenge
} from '@server/services/email-otp-store'
import { HTTPException } from 'hono/http-exception'

const CODE_TTL_MS = 5 * 60 * 1000
const MAX_IN_FLIGHT_DELIVERIES = 32
/** Every failed verification takes at least this long, hiding whether the challenge ever existed. */
const FAILED_VERIFY_FLOOR_MS = 300

const logger = rootLogger.child({ module: 'email-otp' })
const inFlight = new Set<Promise<void>>()

export async function isEmailOtpAvailable(): Promise<boolean> {
  if (!emailOtpConfigured()) return false
  const { authEnabled, needsSetup } = await isAuthEnforced()
  return authEnabled && !needsSetup
}

/** Whether addresses without an account may sign up. */
export async function isEmailOtpAutoProvisionActive(): Promise<boolean> {
  return env.EMAIL_OTP_AUTO_PROVISION && emailOtpConfigured() && (await canProvisionMembers())
}

function hashCode(challengeId: string, subject: OtpSubject, code: string): string {
  const key = env.EMAIL_OTP_HMAC_KEY
  if (!key) throw new Error('EMAIL_OTP_HMAC_KEY is not configured')
  // JSON keeps the field boundaries unambiguous.
  const message = JSON.stringify(['kototv-email-otp-v1', challengeId, subject.userId, subject.email, code])
  return createHmac('sha256', key).update(message).digest('hex')
}

interface CodeRequest {
  email: string
  deviceName: string
  platform: string
  clientName: string
}

async function deliverCode(input: CodeRequest, challengeId: string, requestedAt: Date, expiresAt: Date) {
  const code = generateSixDigitCode()
  try {
    const recipient = await createChallenge({
      email: input.email,
      challengeHash: hashSecret(challengeId),
      device: { deviceName: input.deviceName, platform: input.platform, clientName: input.clientName },
      requestedAt,
      expiresAt,
      allowSignup: env.EMAIL_OTP_AUTO_PROVISION,
      hashCode: (subject) => hashCode(challengeId, subject, code)
    })
    if (recipient) await sendEmailOtp(recipient.email, code)
  } catch (err) {
    // The mail error is sanitized by design; anything else may quote query arguments.
    const details = err instanceof EmailOtpDeliveryError ? { err } : describeDbError(err)
    logger.error(details, 'failed to issue an email sign-in code')
  }
}

/**
 * Accept a code request. The account lookup and the mail run after the response, so neither its content
 * nor its timing depends on whether the address belongs to an eligible member or may sign up.
 */
export function requestEmailOtp(input: CodeRequest) {
  if (inFlight.size >= MAX_IN_FLIGHT_DELIVERIES) {
    throw new HTTPException(429, { message: 'too many requests; please try again later' })
  }
  const challengeId = generateOpaqueToken()
  const requestedAt = new Date()
  const expiresAt = new Date(requestedAt.getTime() + CODE_TTL_MS)

  const delivery = deliverCode(input, challengeId, requestedAt, expiresAt).finally(() => inFlight.delete(delivery))
  inFlight.add(delivery)

  return { challengeId, expiresAt: expiresAt.toISOString(), resendAfterSeconds: RESEND_COOLDOWN_SEC }
}

/** Resolves once every accepted request has been processed. */
export async function emailOtpDeliveriesSettled(): Promise<void> {
  await Promise.all(inFlight)
}

/** Exchange a code for a session; null for every kind of failure. */
export async function verifyEmailOtp(
  challengeId: string,
  code: string
): Promise<{ token: string; user: UserRecord; session: UserSessionRecord } | null> {
  const startedAt = performance.now()
  const { token, ...session } = createSessionCredentials()
  const redeemed = await withSanitizedDbErrors('email-otp.verify', () =>
    redeemChallenge({
      challengeHash: hashSecret(challengeId),
      matches: (subject, codeHash) => safeEqualString(hashCode(challengeId, subject, code), codeHash),
      session,
      allowSignup: env.EMAIL_OTP_AUTO_PROVISION
    })
  )
  if (redeemed) return { token, ...redeemed }
  await Bun.sleep(Math.max(0, FAILED_VERIFY_FLOOR_MS - (performance.now() - startedAt)))
  return null
}

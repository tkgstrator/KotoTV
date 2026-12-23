import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { assertRateLimit, extractClientKey } from '@server/lib/rate-limit'
import { setSessionCookie } from '@server/lib/session-cookie'
import {
  AuthTokenResponseSchema,
  EmailOtpRequestResponseSchema,
  EmailOtpRequestSchema,
  EmailOtpVerifyRequestSchema
} from '@server/schemas/auth.dto'
import { serializeSession, serializeUser } from '@server/services/auth-service'
import { isEmailOtpAvailable, requestEmailOtp, verifyEmailOtp } from '@server/services/email-otp-service'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

async function assertAvailable(): Promise<void> {
  if (!(await isEmailOtpAvailable())) {
    throw new HTTPException(503, { message: 'email sign-in is not available' })
  }
}

const emailOtpRoute = new Hono<{ Variables: AuthVariables }>()
  // POST /api/auth/email-otp/request — same 202 whether or not a code is sent
  .post('/request', zValidator('json', EmailOtpRequestSchema), async (c) => {
    await assertAvailable()
    assertRateLimit({
      bucket: 'auth:email-otp:request',
      key: extractClientKey(c),
      limit: 10,
      windowMs: 60_000
    })
    return c.json(EmailOtpRequestResponseSchema.parse(requestEmailOtp(c.req.valid('json'))), 202)
  })

  // POST /api/auth/email-otp/verify — exchange the emailed code for a session, exactly once
  .post('/verify', zValidator('json', EmailOtpVerifyRequestSchema), async (c) => {
    await assertAvailable()
    assertRateLimit({
      bucket: 'auth:email-otp:verify',
      key: extractClientKey(c),
      limit: 20,
      windowMs: 60_000
    })

    const { challengeId, code } = c.req.valid('json')
    const result = await verifyEmailOtp(challengeId, code)
    if (!result) {
      throw new HTTPException(401, { message: 'invalid or expired code' })
    }
    setSessionCookie(c, result.token)

    const body = AuthTokenResponseSchema.parse({
      token: result.token,
      user: serializeUser(result.user),
      session: serializeSession(result.session, result.session.id)
    })
    return c.json(body)
  })

export default emailOtpRoute

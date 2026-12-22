import { zValidator } from '@hono/zod-validator'
import type { AuthVariables } from '@server/lib/auth-middleware'
import { assertRateLimit, extractClientKey } from '@server/lib/rate-limit'
import {
  ACCESS_REDIRECT_URI,
  AccessAuthorizeQuerySchema,
  AccessExchangeRequestSchema,
  AuthTokenResponseSchema
} from '@server/schemas/auth.dto'
import { createAccessCode, exchangeAccessCode, isAccessLoginAvailable } from '@server/services/access-login-service'
import { verifyAccessToken } from '@server/services/access-token'
import { serializeSession, serializeUser } from '@server/services/auth-service'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

async function assertAvailable(): Promise<void> {
  if (!(await isAccessLoginAvailable())) {
    throw new HTTPException(503, { message: 'Cloudflare Access sign-in is not available' })
  }
}

const accessRoute = new Hono<{ Variables: AuthVariables }>()
  // GET /api/auth/access/authorize — public host only (accessHostGuard), behind Cloudflare Access
  .get('/authorize', async (c) => {
    await assertAvailable()
    assertRateLimit({
      bucket: 'auth:access:authorize',
      key: extractClientKey(c),
      limit: 30,
      windowMs: 60_000
    })

    // Every value comes as an array, so a repeated parameter fails instead of being picked from.
    const query = AccessAuthorizeQuerySchema.safeParse(c.req.queries())
    if (!query.success) {
      throw new HTTPException(400, { message: 'invalid authorization request' })
    }
    const identity = await verifyAccessToken(c.req.header('cf-access-jwt-assertion'))
    if (!identity.ok) {
      throw identity.reason === 'invalid'
        ? new HTTPException(401, { message: 'a valid Cloudflare Access identity is required' })
        : new HTTPException(503, { message: 'Cloudflare Access keys are unavailable; please try again later' })
    }

    const code = await createAccessCode({
      email: identity.email,
      codeChallenge: query.data.code_challenge[0],
      tokenExpiresAt: identity.expiresAt
    })
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    // Both values are base64url, so they need no escaping.
    return c.redirect(`${ACCESS_REDIRECT_URI}?code=${code}&state=${query.data.state[0]}`, 302)
  })

  // POST /api/auth/access/exchange — private host only; trades the code and PKCE verifier for a session
  .post('/exchange', zValidator('json', AccessExchangeRequestSchema), async (c) => {
    await assertAvailable()
    assertRateLimit({
      bucket: 'auth:access:exchange',
      key: extractClientKey(c),
      limit: 20,
      windowMs: 60_000
    })

    const result = await exchangeAccessCode(c.req.valid('json'))
    if (!result.ok) {
      throw result.reason === 'invalid_code'
        ? new HTTPException(401, { message: 'invalid or expired code' })
        : new HTTPException(403, { message: 'this account cannot sign in with Cloudflare Access' })
    }

    // Native apps only, so no session cookie: one could outlive a sign-in the app has cancelled.
    const body = AuthTokenResponseSchema.parse({
      token: result.token,
      user: serializeUser(result.user),
      session: serializeSession(result.session, result.session.id)
    })
    c.header('Cache-Control', 'no-store')
    return c.json(body)
  })

export default accessRoute

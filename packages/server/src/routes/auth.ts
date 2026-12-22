import { zValidator } from '@hono/zod-validator'
import { type AuthVariables, requireAuth } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { assertRateLimit, extractClientKey } from '@server/lib/rate-limit'
import { clearSessionCookie, setSessionCookie } from '@server/lib/session-cookie'
import accessRoute from '@server/routes/auth-access'
import emailOtpRoute from '@server/routes/auth-email-otp'
import {
  AuthStatusResponseSchema,
  AuthTokenResponseSchema,
  ChangePasswordRequestSchema,
  LoginRequestSchema,
  QuickConnectAuthorizeRequestSchema,
  QuickConnectAuthorizeResponseSchema,
  QuickConnectExchangeRequestSchema,
  QuickConnectInitiateRequestSchema,
  QuickConnectInitiateResponseSchema,
  QuickConnectStatusRequestSchema,
  QuickConnectStatusResponseSchema,
  SessionListResponseSchema,
  SetupAdminRequestSchema
} from '@server/schemas/auth.dto'
import { isAccessLoginAvailable } from '@server/services/access-login-service'
import {
  createQuickConnectSession,
  hashPassword,
  hashSecret,
  invalidateUserCountCache,
  isAuthEnforced,
  issueSession,
  safeEqualString,
  serializeSession,
  serializeUser,
  verifyDummyPassword,
  verifyPassword
} from '@server/services/auth-service'
import { getAuthStore } from '@server/services/auth-store'
import { isEmailOtpAutoProvisionActive, isEmailOtpAvailable } from '@server/services/email-otp-service'
import { streamManager } from '@server/services/stream-manager'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'

const SessionIdParamSchema = z.object({
  id: z.string().uuid()
})

const authRoute = new Hono<{ Variables: AuthVariables }>()
  // GET /api/auth/status — public discovery endpoint for Web & Apple native clients
  .get('/status', async (c) => {
    const { authEnabled, needsSetup } = await isAuthEnforced()
    const auth = c.get('auth')
    const accessLoginEnabled = await isAccessLoginAvailable()
    const body = AuthStatusResponseSchema.parse({
      authEnabled,
      needsSetup,
      quickConnectEnabled: !needsSetup,
      emailOtpEnabled: await isEmailOtpAvailable(),
      emailOtpAutoProvision: await isEmailOtpAutoProvisionActive(),
      accessLoginEnabled,
      accessAuthorizeUrl: accessLoginEnabled ? env.CF_ACCESS_AUTHORIZE_URL : null,
      authenticated: auth !== null,
      user: auth ? serializeUser(auth.user) : null
    })
    return c.json(body)
  })

  // POST /api/auth/setup — atomically create initial admin when zero users exist
  .post('/setup', zValidator('json', SetupAdminRequestSchema), async (c) => {
    assertRateLimit({
      bucket: 'auth:setup',
      key: extractClientKey(c),
      limit: 10,
      windowMs: 60_000
    })

    const input = c.req.valid('json')

    if (env.SETUP_TOKEN) {
      const provided = c.req.header('x-setup-token') ?? input.setupToken ?? ''
      if (!safeEqualString(provided, env.SETUP_TOKEN)) {
        throw new HTTPException(403, { message: 'invalid setup token' })
      }
    }

    const store = getAuthStore()
    if ((await store.countUsers()) > 0) {
      throw new HTTPException(409, { message: 'initial setup already completed' })
    }

    const passwordHash = await hashPassword(input.password)
    const user = await store.createInitialAdmin({
      username: input.username.toLowerCase(),
      displayName: input.displayName,
      passwordHash
    })
    if (!user) {
      throw new HTTPException(409, { message: 'initial setup already completed' })
    }
    invalidateUserCountCache()

    const { token, session } = await issueSession({
      user,
      deviceName: input.deviceName,
      platform: input.platform,
      clientName: input.clientName
    })
    setSessionCookie(c, token)

    const body = AuthTokenResponseSchema.parse({
      token,
      user: serializeUser(user),
      session: serializeSession(session, session.id)
    })
    return c.json(body, 201)
  })

  // POST /api/auth/login — username/password login with rate limiting and timing shield
  .post('/login', zValidator('json', LoginRequestSchema), async (c) => {
    const input = c.req.valid('json')
    const normalizedUsername = input.username.toLowerCase()
    const clientKey = extractClientKey(c)

    assertRateLimit({
      bucket: 'auth:login:ip',
      key: clientKey,
      limit: 20,
      windowMs: 60_000
    })
    assertRateLimit({
      bucket: 'auth:login:user',
      key: `${clientKey}:${normalizedUsername}`,
      limit: 10,
      windowMs: 60_000
    })

    const store = getAuthStore()
    const user = await store.findUserByUsername(normalizedUsername)

    if (!user || user.disabled) {
      await verifyDummyPassword(input.password)
      throw new HTTPException(401, { message: 'invalid username or password' })
    }

    const valid = await verifyPassword(input.password, user.passwordHash)
    if (!valid) {
      throw new HTTPException(401, { message: 'invalid username or password' })
    }

    const { token, session } = await issueSession({
      user,
      deviceName: input.deviceName,
      platform: input.platform,
      clientName: input.clientName
    })
    setSessionCookie(c, token)

    const body = AuthTokenResponseSchema.parse({
      token,
      user: serializeUser(user),
      session: serializeSession(session, session.id)
    })
    return c.json(body)
  })

  // /api/auth/access/{authorize,exchange} — browser sign-in through Cloudflare Access
  .route('/access', accessRoute)

  // POST /api/auth/email-otp/{request,verify} — emailed one-time code sign-in for members
  .route('/email-otp', emailOtpRoute)

  // POST /api/auth/logout — public so expired sessions can always clear their cookie
  .post('/logout', async (c) => {
    const auth = c.get('auth')
    if (auth) {
      await getAuthStore().revokeSession(auth.session.id, new Date())
      streamManager.revokeAuthSessionLeases(auth.session.id)
    }
    clearSessionCookie(c)
    return new Response(null, { status: 204 })
  })

  // GET /api/auth/me — current authenticated user + session
  .get('/me', (c) => {
    const auth = requireAuth(c)
    return c.json({
      user: serializeUser(auth.user),
      session: serializeSession(auth.session, auth.session.id)
    })
  })

  // POST /api/auth/password — change own password, revoke all old sessions, and issue fresh session
  .post('/password', zValidator('json', ChangePasswordRequestSchema), async (c) => {
    const auth = requireAuth(c)
    assertRateLimit({
      bucket: 'auth:password',
      key: auth.user.id,
      limit: 10,
      windowMs: 60_000
    })

    const { currentPassword, newPassword } = c.req.valid('json')
    const valid = await verifyPassword(currentPassword, auth.user.passwordHash)
    if (!valid) {
      throw new HTTPException(401, { message: 'current password is incorrect' })
    }

    const store = getAuthStore()
    const nextHash = await hashPassword(newPassword)
    const updated = await store.updateUserAtomic(auth.user.id, { passwordHash: nextHash })
    if (!updated.ok) {
      throw new HTTPException(404, { message: 'user not found' })
    }

    // updateUserAtomic already revoked every session. Revoking again here could hit a newer sign-in.
    streamManager.revokeUserLeases(auth.user.id)

    const { token, session } = await issueSession({
      user: updated.value,
      deviceName: auth.session.deviceName,
      platform: auth.session.platform,
      clientName: auth.session.clientName
    })
    setSessionCookie(c, token)

    const body = AuthTokenResponseSchema.parse({
      token,
      user: serializeUser(updated.value),
      session: serializeSession(session, session.id)
    })
    return c.json(body)
  })

  // GET /api/auth/sessions — list active device sessions for current user
  .get('/sessions', async (c) => {
    const auth = requireAuth(c)
    const rows = await getAuthStore().listSessionsByUser(auth.user.id)
    const body = SessionListResponseSchema.parse({
      sessions: rows.map((row) => serializeSession(row, auth.session.id))
    })
    return c.json(body)
  })

  // DELETE /api/auth/sessions/:id — revoke a specific device session
  .delete('/sessions/:id', zValidator('param', SessionIdParamSchema), async (c) => {
    const auth = requireAuth(c)
    const { id } = c.req.valid('param')
    const store = getAuthStore()
    const target = await store.findSessionById(id)
    if (!target) {
      throw new HTTPException(404, { message: 'session not found' })
    }
    if (target.userId !== auth.user.id && auth.user.role !== 'admin') {
      throw new HTTPException(403, { message: 'cannot revoke another user session' })
    }
    await store.revokeSession(id, new Date())
    streamManager.revokeAuthSessionLeases(id)
    return new Response(null, { status: 204 })
  })

  // POST /api/auth/quick-connect/initiate — start 6-digit pairing from tvOS/iOS/iPadOS/macOS
  .post('/quick-connect/initiate', zValidator('json', QuickConnectInitiateRequestSchema), async (c) => {
    assertRateLimit({
      bucket: 'auth:qc:initiate',
      key: extractClientKey(c),
      limit: 15,
      windowMs: 60_000
    })

    const store = getAuthStore()
    if ((await store.countUsers()) === 0) {
      throw new HTTPException(409, { message: 'initial admin setup is required before using quick connect' })
    }
    const input = c.req.valid('json')
    const created = await createQuickConnectSession(input)
    const body = QuickConnectInitiateResponseSchema.parse({
      secret: created.secret,
      code: created.code,
      expiresAt: created.expiresAt.toISOString()
    })
    return c.json(body, 201)
  })

  // POST /api/auth/quick-connect/status — poll authorization status without leaking secret in URLs
  .post('/quick-connect/status', zValidator('json', QuickConnectStatusRequestSchema), async (c) => {
    const { secret } = c.req.valid('json')
    const store = getAuthStore()
    const row = await store.findQuickConnectBySecretHash(hashSecret(secret))
    if (!row) {
      throw new HTTPException(404, { message: 'quick connect session not found' })
    }

    const now = new Date()
    let status = row.status
    if (status === 'pending' && row.expiresAt <= now) {
      status = 'expired'
      await store.updateQuickConnect(row.id, { status: 'expired' })
    }

    const body = QuickConnectStatusResponseSchema.parse({
      status,
      code: row.code,
      expiresAt: row.expiresAt.toISOString(),
      deviceName: row.deviceName,
      platform: row.platform
    })
    return c.json(body)
  })

  // POST /api/auth/quick-connect/authorize — approve a 6-digit code from an authenticated device
  .post('/quick-connect/authorize', zValidator('json', QuickConnectAuthorizeRequestSchema), async (c) => {
    const auth = requireAuth(c)
    assertRateLimit({
      bucket: 'auth:qc:authorize',
      key: auth.user.id,
      limit: 10,
      windowMs: 60_000
    })

    const { code } = c.req.valid('json')
    const store = getAuthStore()
    const result = await store.authorizeQuickConnectAtomic({
      code,
      userId: auth.user.id,
      now: new Date()
    })

    if (!result.ok) {
      if (result.reason === 'not_found') {
        throw new HTTPException(404, { message: 'quick connect code not found' })
      }
      if (result.reason === 'expired') {
        throw new HTTPException(410, { message: 'quick connect code expired' })
      }
      throw new HTTPException(409, { message: `quick connect code already ${result.status ?? 'handled'}` })
    }

    const body = QuickConnectAuthorizeResponseSchema.parse({
      authorized: true,
      deviceName: result.record.deviceName,
      platform: result.record.platform,
      clientName: result.record.clientName
    })
    return c.json(body)
  })

  // POST /api/auth/quick-connect/exchange — atomic one-time exchange of an authorized secret for a Bearer token
  .post('/quick-connect/exchange', zValidator('json', QuickConnectExchangeRequestSchema), async (c) => {
    const { secret } = c.req.valid('json')
    const store = getAuthStore()
    const result = await store.consumeQuickConnectAtomic({
      secretHash: hashSecret(secret),
      now: new Date()
    })

    if (!result.ok) {
      if (result.reason === 'not_found') {
        throw new HTTPException(404, { message: 'quick connect session not found' })
      }
      if (result.reason === 'expired') {
        throw new HTTPException(410, { message: 'quick connect session expired' })
      }
      if (result.reason === 'pending') {
        throw new HTTPException(409, { message: 'quick connect not yet authorized' })
      }
      throw new HTTPException(409, { message: `quick connect session is ${result.status ?? 'unavailable'}` })
    }

    if (!result.record.userId) {
      throw new HTTPException(409, { message: 'quick connect session has no authorizing user' })
    }

    const user = await store.findUserById(result.record.userId)
    if (!user || user.disabled) {
      throw new HTTPException(403, { message: 'authorizing user is unavailable' })
    }

    const { token, session } = await issueSession({
      user,
      deviceName: result.record.deviceName,
      platform: result.record.platform,
      clientName: result.record.clientName
    })
    setSessionCookie(c, token)

    const body = AuthTokenResponseSchema.parse({
      token,
      user: serializeUser(user),
      session: serializeSession(session, session.id)
    })
    return c.json(body)
  })

export default authRoute

import { env } from '@server/lib/config'
import {
  type AuthContextValue,
  isAuthEnforced,
  resolveAuthFromToken,
  SESSION_COOKIE_NAME
} from '@server/services/auth-service'
import type { Context, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'

export interface AuthVariables {
  auth: AuthContextValue | null
}

function extractBearerToken(c: Context): string | undefined {
  const header = c.req.header('authorization')
  if (header?.toLowerCase().startsWith('bearer ')) {
    const token = header.slice(7).trim()
    if (token.length > 0) return token
  }
  return undefined
}

export function extractBearerOrCookieToken(c: Context): {
  token: string | undefined
  source: 'bearer' | 'cookie' | null
} {
  const bearer = extractBearerToken(c)
  if (bearer) return { token: bearer, source: 'bearer' }
  const cookie = getCookie(c, SESSION_COOKIE_NAME)
  if (cookie) return { token: cookie, source: 'cookie' }
  return { token: undefined, source: null }
}

const SETUP_ALLOWED_PATHS = new Set([
  '/api/status',
  '/api/ready',
  '/api/version',
  '/api/auth/status',
  '/api/auth/setup'
])

const PUBLIC_EXACT_PATHS = new Set([
  ...SETUP_ALLOWED_PATHS,
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/access/authorize',
  '/api/auth/access/exchange',
  '/api/auth/email-otp/request',
  '/api/auth/email-otp/verify',
  '/api/auth/quick-connect/initiate',
  '/api/auth/quick-connect/status',
  '/api/auth/quick-connect/exchange'
])

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Capability-URL HLS playlist & segment endpoints use an unguessable per-viewer
 * UUIDv4 leaseId created by an authenticated POST /api/streams/live/:channelId
 * or POST /api/streams/recording/:recordingId, enabling native AVPlayer / AirPlay / PiP.
 */
function isPublicStreamMediaRequest(method: string, path: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  return /^\/api\/streams\/[0-9a-f-]{36}\/(playlist\.m3u8|init\.mp4|stream\.ts|\d{4,6}\.(ts|m4s)|seg\.\d+\.m4s|part\.\d+\.\d+\.m4s)$/i.test(
    path
  )
}

function verifyCookieCsrf(c: Context): void {
  const secFetchSite = c.req.header('sec-fetch-site')?.toLowerCase()
  if (secFetchSite === 'cross-site') {
    throw new HTTPException(403, { message: 'cross-site request blocked' })
  }
  const origin = c.req.header('origin')
  if (origin) {
    let originHost: string
    try {
      originHost = new URL(origin).host.toLowerCase()
    } catch {
      throw new HTTPException(403, { message: 'invalid origin header' })
    }
    const requestHost = (
      (env.TRUST_PROXY ? c.req.header('x-forwarded-host')?.split(',')[0]?.trim() : undefined) ||
      c.req.header('host') ||
      new URL(c.req.url).host
    ).toLowerCase()
    if (originHost !== requestHost) {
      throw new HTTPException(403, { message: 'cross-origin request blocked' })
    }
  }
}

export const authMiddleware: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
  const { token, source } = extractBearerOrCookieToken(c)
  const resolved = await resolveAuthFromToken(token)
  c.set('auth', resolved)

  const path = c.req.path
  if (!path.startsWith('/api/')) {
    await next()
    return
  }

  // Cookie-authenticated state-changing requests must pass Origin / Sec-Fetch-Site checks.
  if (source === 'cookie' && STATE_CHANGING_METHODS.has(c.req.method)) {
    verifyCookieCsrf(c)
  }

  const { authEnabled, needsSetup } = await isAuthEnforced()

  // Initial setup lockdown: while zero users exist (unless AUTH_MODE=disabled),
  // block all API endpoints except status/ready/version/auth-status/auth-setup.
  if (needsSetup) {
    if (SETUP_ALLOWED_PATHS.has(path)) {
      await next()
      return
    }
    return c.json(
      {
        error: {
          code: 'SETUP_REQUIRED',
          message: 'initial admin setup is required'
        },
        requestId: c.get('requestId')
      },
      503
    )
  }

  if (PUBLIC_EXACT_PATHS.has(path) || isPublicStreamMediaRequest(c.req.method, path)) {
    await next()
    return
  }

  if (authEnabled && resolved === null) {
    throw new HTTPException(401, { message: 'authentication required' })
  }

  await next()
}

export function requireAuth(c: Context<{ Variables: AuthVariables }>): AuthContextValue {
  const auth = c.get('auth')
  if (!auth) {
    throw new HTTPException(401, { message: 'authentication required' })
  }
  return auth
}

export function requireAdmin(c: Context<{ Variables: AuthVariables }>): AuthContextValue {
  const auth = requireAuth(c)
  if (auth.user.role !== 'admin') {
    throw new HTTPException(403, { message: 'admin role required' })
  }
  return auth
}

/**
 * Enforces admin role whenever auth is enabled; returns null only when AUTH_MODE=disabled.
 */
export function requireAdminIfEnforced(c: Context<{ Variables: AuthVariables }>): AuthContextValue | null {
  if (env.AUTH_MODE === 'disabled') {
    return c.get('auth')
  }
  return requireAdmin(c)
}

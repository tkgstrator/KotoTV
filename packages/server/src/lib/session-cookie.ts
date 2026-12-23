import { env } from '@server/lib/config'
import { SESSION_COOKIE_NAME } from '@server/services/auth-service'
import type { Context } from 'hono'
import { deleteCookie, setCookie } from 'hono/cookie'

function shouldUseSecureCookie(c: Context): boolean {
  if (env.COOKIE_SECURE === 'true') return true
  if (env.COOKIE_SECURE === 'false') return false
  if (env.TRUST_PROXY) {
    const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
    if (proto === 'https') return true
    if (proto === 'http') return false
  }
  return c.req.url.startsWith('https://')
}

function cookieBaseOptions(c: Context) {
  return {
    httpOnly: true,
    sameSite: 'Lax' as const,
    path: '/',
    secure: shouldUseSecureCookie(c)
  }
}

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE_NAME, token, {
    ...cookieBaseOptions(c),
    maxAge: env.SESSION_TTL_DAYS * 24 * 60 * 60
  })
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE_NAME, cookieBaseOptions(c))
}

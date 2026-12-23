// The Cloudflare Access sign-in needs one publicly reachable hostname. This guard keeps that hostname to
// a single endpoint even if the edge rules in front of it are missing or wrong.

import { env } from '@server/lib/config'
import type { MiddlewareHandler } from 'hono'

export const ACCESS_AUTHORIZE_PATH = '/api/auth/access/authorize'

function hostnameOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).hostname.replace(/\.$/, '') : null
}

/**
 * On the host of CF_ACCESS_AUTHORIZE_URL only `GET /api/auth/access/authorize` exists; on every other
 * host it does not. X-Forwarded-Host is deliberately ignored, whatever TRUST_PROXY says: any client can
 * send it, and Cloudflare Tunnel already passes the real name in Host.
 */
export const accessHostGuard: MiddlewareHandler = async (c, next) => {
  const loginHost = env.CF_ACCESS_AUTHORIZE_URL && hostnameOf(env.CF_ACCESS_AUTHORIZE_URL)
  if (!loginHost) return next()

  const onLoginHost = [hostnameOf(`http://${c.req.header('host')}`), hostnameOf(c.req.url)].includes(loginHost)
  const isAuthorize = c.req.path === ACCESS_AUTHORIZE_PATH
  // Hono serves HEAD through GET handlers, so the method has to be checked here.
  const allowed = onLoginHost ? isAuthorize && c.req.method === 'GET' : !isAuthorize
  if (allowed) {
    await next()
  } else {
    c.res = c.json({ error: { code: 'NOT_FOUND', message: 'not found' }, requestId: c.get('requestId') }, 404)
  }
  if (onLoginHost) {
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
  }
}

// Verifies the application token Cloudflare Access adds to requests that passed its policy.
// jose errors carry the decoded payload (including the email), so only their code is ever logged.

import { env } from '@server/lib/config'
import { logger as rootLogger } from '@server/lib/logger'
import { NormalizedEmailSchema } from '@server/schemas/auth.dto'
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose'
import { z } from 'zod'

/** Allowed clock difference to Cloudflare for `iat` and `nbf`, which are set to the moment of sign-in. */
const CLOCK_TOLERANCE_SEC = 30

const logger = rootLogger.child({ module: 'access-login' })

const ClaimsSchema = z.object({
  /** 'org' is the team-wide session token, which is not meant for this application. */
  type: z.literal('app'),
  /** Empty for service tokens. */
  sub: z.string().trim().min(1),
  email: NormalizedEmailSchema,
  /** Only present for service tokens and client certificates. */
  common_name: z.undefined(),
  iat: z.number(),
  exp: z.number()
})

/** Codes that blame the token. Everything else means the signing keys could not be fetched or read. */
const INVALID_TOKEN_CODE =
  /^ERR_(JWT_|JWS_|JOSE_ALG_NOT_ALLOWED|JOSE_NOT_SUPPORTED|JWKS_NO_MATCHING_KEY|JWKS_MULTIPLE_MATCHING_KEYS)/

let cachedKeys: { issuer: string; getKey: JWTVerifyGetKey } | null = null

/** jose caches the keys, refetches on an unknown `kid` (Access rotates them) and never follows redirects. */
function signingKeys(issuer: string): JWTVerifyGetKey {
  if (cachedKeys?.issuer !== issuer) {
    cachedKeys = { issuer, getKey: createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)) }
  }
  return cachedKeys.getKey
}

export type AccessTokenResult =
  | { ok: true; email: string; expiresAt: Date }
  | { ok: false; reason: 'invalid' | 'keys_unavailable' }

export async function verifyAccessToken(token: string | undefined): Promise<AccessTokenResult> {
  const { CF_ACCESS_TEAM_DOMAIN: teamDomain, CF_ACCESS_AUD: audience } = env
  if (!token || !teamDomain || !audience) return { ok: false, reason: 'invalid' }
  const issuer = `https://${teamDomain}`

  let payload: unknown
  try {
    const verified = await jwtVerify(token, signingKeys(issuer), {
      algorithms: ['RS256'],
      issuer,
      audience,
      requiredClaims: ['exp', 'iat', 'sub'],
      clockTolerance: CLOCK_TOLERANCE_SEC
    })
    payload = verified.payload
  } catch (err) {
    const code = String((err as { code?: unknown } | null)?.code ?? 'UNKNOWN')
    const reason = INVALID_TOKEN_CODE.test(code) ? 'invalid' : 'keys_unavailable'
    logger.warn({ code, reason }, 'Access token verification failed')
    return { ok: false, reason }
  }

  const claims = ClaimsSchema.safeParse(payload)
  const now = Date.now()
  // The tolerance above is meant for nbf; an expired token stays expired.
  if (!claims.success || claims.data.exp * 1000 <= now || claims.data.iat * 1000 > now + CLOCK_TOLERANCE_SEC * 1000) {
    logger.warn({ claims: claims.error?.issues.map((i) => i.path.join('.')) }, 'Access token claims rejected')
    return { ok: false, reason: 'invalid' }
  }
  return { ok: true, email: claims.data.email, expiresAt: new Date(claims.data.exp * 1000) }
}

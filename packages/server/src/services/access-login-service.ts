// Cloudflare Access browser sign-in: a verified Access identity is turned into a one-time code that only
// the app holding the PKCE verifier can exchange for a session.

import { createHash } from 'node:crypto'
import { env } from '@server/lib/config'
import { withSanitizedDbErrors } from '@server/lib/db-errors'
import { prisma } from '@server/lib/prisma'
import { ACCOUNT_TX_OPTIONS, lockAccounts, resolveVerifiedMember } from '@server/services/account-tx'
import {
  canProvisionMembers,
  createSessionCredentials,
  generateOpaqueToken,
  hashSecret,
  safeEqualString
} from '@server/services/auth-service'
import type { UserRecord, UserSessionRecord } from '@server/services/auth-store'

export const ACCESS_CODE_TTL_MS = 90_000
export const MAX_PENDING_ACCESS_CODES = 5

export function accessLoginConfigured(): boolean {
  return Boolean(env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD && env.CF_ACCESS_AUTHORIZE_URL)
}

export async function isAccessLoginAvailable(): Promise<boolean> {
  return accessLoginConfigured() && (await canProvisionMembers())
}

/** Issue a code for a verified identity. It never outlives the Access token it was derived from. */
export async function createAccessCode(input: {
  email: string
  codeChallenge: string
  tokenExpiresAt: Date
}): Promise<string> {
  const { email, codeChallenge } = input
  const code = generateOpaqueToken()
  await withSanitizedDbErrors('access-login.authorize', () =>
    prisma.$transaction(async (tx) => {
      await lockAccounts(tx)
      const now = new Date()
      const keep = await tx.accessAuthCode.findMany({
        where: { email, expiresAt: { gt: now } },
        orderBy: { createdAt: 'desc' },
        take: MAX_PENDING_ACCESS_CODES - 1,
        select: { id: true }
      })
      await tx.accessAuthCode.deleteMany({ where: { email, id: { notIn: keep.map((row) => row.id) } } })
      await tx.accessAuthCode.create({
        data: {
          codeHash: hashSecret(code),
          email,
          codeChallenge,
          expiresAt: new Date(Math.min(input.tokenExpiresAt.getTime(), now.getTime() + ACCESS_CODE_TTL_MS))
        }
      })
    }, ACCOUNT_TX_OPTIONS)
  )
  return code
}

export type AccessExchangeResult =
  | { ok: true; token: string; user: UserRecord; session: UserSessionRecord }
  /** `ineligible`: the identity is proven, but its account is disabled or an admin. */
  | { ok: false; reason: 'invalid_code' | 'ineligible' }

export async function exchangeAccessCode(input: {
  code: string
  codeVerifier: string
  deviceName: string
  platform: string
  clientName: string
}): Promise<AccessExchangeResult> {
  const { deviceName, platform, clientName } = input
  const { token, ...credentials } = createSessionCredentials()
  const where = { codeHash: hashSecret(input.code) }
  return withSanitizedDbErrors('access-login.exchange', () =>
    prisma.$transaction(async (tx): Promise<AccessExchangeResult> => {
      await lockAccounts(tx)
      const pending = await tx.accessAuthCode.findUnique({ where })
      if (!pending) return { ok: false, reason: 'invalid_code' }
      // Failures below return instead of throwing: a throw would roll this back and allow another try.
      await tx.accessAuthCode.delete({ where })

      const challenge = createHash('sha256').update(input.codeVerifier).digest('base64url')
      if (pending.expiresAt <= new Date() || !safeEqualString(challenge, pending.codeChallenge)) {
        return { ok: false, reason: 'invalid_code' }
      }
      const user = await resolveVerifiedMember(tx, pending.email)
      if (!user) return { ok: false, reason: 'ineligible' }
      const session = await tx.userSession.create({
        data: { userId: user.id, ...credentials, deviceName, platform, clientName }
      })
      return { ok: true, token, user, session }
    }, ACCOUNT_TX_OPTIONS)
  )
}

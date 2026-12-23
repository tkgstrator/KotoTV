import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { env } from '@server/lib/config'
import type { AdminUser, AuthUser, UserSessionDto } from '@server/schemas/auth.dto'
import { getAuthStore, onAuthStoreChange, type UserRecord, type UserSessionRecord } from '@server/services/auth-store'
import { HTTPException } from 'hono/http-exception'

export const SESSION_COOKIE_NAME = 'kototv_session'
const MAX_CONCURRENT_ARGON2 = 4
const MAX_PENDING_QUICK_CONNECTS = 100

// ---------------------------------------------------------------------------
// Argon2id concurrency semaphore — caps simultaneous memory-hard hashes
// ---------------------------------------------------------------------------

let activeArgon2 = 0
const argon2Waiters: Array<() => void> = []

async function withArgon2Slot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeArgon2 >= MAX_CONCURRENT_ARGON2) {
    await new Promise<void>((resolve) => {
      argon2Waiters.push(resolve)
    })
  }
  activeArgon2 += 1
  try {
    return await fn()
  } finally {
    activeArgon2 -= 1
    const next = argon2Waiters.shift()
    if (next) next()
  }
}

// Lazily generated dummy hash so missing/disabled logins spend identical Argon2 time.
let dummyPasswordHashPromise: Promise<string> | null = null
function getDummyPasswordHash(): Promise<string> {
  if (!dummyPasswordHashPromise) {
    dummyPasswordHashPromise = Bun.password.hash('kototv-dummy-timing-shield-password', { algorithm: 'argon2id' })
  }
  return dummyPasswordHashPromise
}

// ---------------------------------------------------------------------------
// Cached user-existence flag (avoids SELECT COUNT(*) on every request)
// ---------------------------------------------------------------------------

let cachedHasUsers: boolean | null = null

export function invalidateUserCountCache(): void {
  cachedHasUsers = null
}

onAuthStoreChange(() => {
  cachedHasUsers = null
})

async function hasAnyUsers(): Promise<boolean> {
  if (cachedHasUsers !== null) return cachedHasUsers
  const count = await getAuthStore().countUsers()
  cachedHasUsers = count > 0
  return cachedHasUsers
}

// ---------------------------------------------------------------------------
// Crypto & password helpers
// ---------------------------------------------------------------------------

export function hashSecret(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

export function generateOpaqueToken(): string {
  return randomBytes(32).toString('base64url')
}

export function generateSixDigitCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

export function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export async function hashPassword(password: string): Promise<string> {
  return withArgon2Slot(() => Bun.password.hash(password, { algorithm: 'argon2id' }))
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return withArgon2Slot(async () => {
    try {
      return await Bun.password.verify(password, hash)
    } catch {
      return false
    }
  })
}

export async function verifyDummyPassword(password: string): Promise<void> {
  const dummy = await getDummyPasswordHash()
  await verifyPassword(password, dummy)
}

// ---------------------------------------------------------------------------
// Serialization & sessions
// ---------------------------------------------------------------------------

export function serializeUser(row: UserRecord): AuthUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    role: row.role,
    disabled: row.disabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

/** For admin-only responses; the email must not reach any other endpoint. */
export function serializeAdminUser(row: UserRecord): AdminUser {
  return { ...serializeUser(row), email: row.email }
}

export function serializeSession(row: UserSessionRecord, currentSessionId?: string): UserSessionDto {
  return {
    id: row.id,
    deviceName: row.deviceName,
    platform: row.platform,
    clientName: row.clientName,
    lastUsedAt: row.lastUsedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    isCurrent: currentSessionId !== undefined && row.id === currentSessionId
  }
}

export function createSessionCredentials(): { token: string; tokenHash: string; expiresAt: Date } {
  const token = generateOpaqueToken()
  return {
    token,
    tokenHash: hashSecret(token),
    expiresAt: new Date(Date.now() + env.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000)
  }
}

export async function issueSession(params: {
  user: UserRecord
  deviceName: string
  platform: string
  clientName: string
}): Promise<{ token: string; session: UserSessionRecord }> {
  const { token, tokenHash, expiresAt } = createSessionCredentials()

  const session = await getAuthStore().createSession({
    userId: params.user.id,
    tokenHash,
    deviceName: params.deviceName,
    platform: params.platform,
    clientName: params.clientName,
    expiresAt
  })

  return { token, session }
}

export interface AuthContextValue {
  user: UserRecord
  session: UserSessionRecord
}

export async function resolveAuthFromToken(rawToken: string | undefined): Promise<AuthContextValue | null> {
  if (!rawToken) return null
  const store = getAuthStore()
  const record = await store.findActiveSessionByTokenHash(hashSecret(rawToken))
  if (!record) return null

  const now = new Date()
  if (record.expiresAt <= now || record.user.disabled) {
    return null
  }

  // Throttle lastUsedAt updates to avoid writing on every single API request
  if (now.getTime() - record.lastUsedAt.getTime() > 60_000) {
    store.touchSession(record.id, now).catch(() => {})
  }

  const { user, ...session } = record
  return { user, session }
}

export async function isAuthEnforced(): Promise<{ authEnabled: boolean; needsSetup: boolean }> {
  if (env.AUTH_MODE === 'disabled') {
    return { authEnabled: false, needsSetup: false }
  }
  const hasUsers = await hasAnyUsers()
  const needsSetup = !hasUsers
  if (env.AUTH_MODE === 'required') {
    return { authEnabled: true, needsSetup }
  }
  // 'auto': locked down to setup-only while zero users exist; auth enforced once an admin exists
  return { authEnabled: !needsSetup, needsSetup }
}

/**
 * Sign-in methods that create members on their own need enforced auth and an active admin: a member
 * created before the initial setup would lock everybody out of it.
 */
export async function canProvisionMembers(): Promise<boolean> {
  const { authEnabled, needsSetup } = await isAuthEnforced()
  return authEnabled && !needsSetup && (await getAuthStore().countActiveAdmins()) > 0
}

export async function createQuickConnectSession(params: {
  deviceName: string
  platform: string
  clientName: string
}): Promise<{ secret: string; code: string; expiresAt: Date }> {
  const store = getAuthStore()
  const now = new Date()
  await store.purgeExpiredQuickConnects(now)

  const pendingCount = await store.countPendingQuickConnects(now)
  if (pendingCount >= MAX_PENDING_QUICK_CONNECTS) {
    throw new HTTPException(429, { message: 'too many pending quick connect requests' })
  }

  const secret = generateOpaqueToken()
  const secretHash = hashSecret(secret)
  const expiresAt = new Date(now.getTime() + env.QUICK_CONNECT_TTL_SEC * 1000)

  // Retry on the rare 6-digit code collision
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = generateSixDigitCode()
    const existing = await store.findQuickConnectByCode(code)
    if (existing && existing.expiresAt > now && existing.status === 'pending') {
      continue
    }
    try {
      await store.createQuickConnect({
        secretHash,
        code,
        deviceName: params.deviceName,
        platform: params.platform,
        clientName: params.clientName,
        expiresAt
      })
      return { secret, code, expiresAt }
    } catch {
      // Unique constraint collision — retry with a fresh code
    }
  }

  throw new HTTPException(503, { message: 'failed to allocate quick connect code' })
}

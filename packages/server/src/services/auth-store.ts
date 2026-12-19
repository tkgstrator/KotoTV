import { prisma } from '@server/lib/prisma'
import type { UserRole } from '@server/schemas/auth.dto'

const SETUP_ADVISORY_LOCK_ID = 7349123401n
const ADMIN_MUTATION_ADVISORY_LOCK_ID = 7349123402n

export interface UserRecord {
  id: string
  username: string
  displayName: string
  passwordHash: string
  role: UserRole
  disabled: boolean
  createdAt: Date
  updatedAt: Date
}

export interface UserSessionRecord {
  id: string
  userId: string
  tokenHash: string
  deviceName: string
  platform: string
  clientName: string
  lastUsedAt: Date
  expiresAt: Date
  revokedAt: Date | null
  createdAt: Date
}

export type QuickConnectStatusValue = 'pending' | 'authorized' | 'consumed' | 'expired'

export interface QuickConnectRecord {
  id: string
  secretHash: string
  code: string
  deviceName: string
  platform: string
  clientName: string
  status: QuickConnectStatusValue
  userId: string | null
  expiresAt: Date
  authorizedAt: Date | null
  consumedAt: Date | null
  createdAt: Date
}

export type QuickConnectAuthorizeResult =
  | { ok: true; record: QuickConnectRecord }
  | { ok: false; reason: 'not_found' | 'expired' | 'already_handled'; status?: QuickConnectStatusValue }

export type QuickConnectConsumeResult =
  | { ok: true; record: QuickConnectRecord }
  | { ok: false; reason: 'not_found' | 'expired' | 'pending' | 'already_handled'; status?: QuickConnectStatusValue }

export type AtomicAdminGuardResult<T> = { ok: true; value: T } | { ok: false; reason: 'not_found' | 'last_admin' }

export interface AuthStore {
  countUsers(): Promise<number>
  countActiveAdmins(): Promise<number>
  findUserById(id: string): Promise<UserRecord | null>
  findUserByUsername(username: string): Promise<UserRecord | null>
  listUsers(): Promise<UserRecord[]>
  createInitialAdmin(input: { username: string; displayName: string; passwordHash: string }): Promise<UserRecord | null>
  createUser(input: {
    username: string
    displayName: string
    passwordHash: string
    role: UserRole
  }): Promise<UserRecord>
  updateUserAtomic(
    id: string,
    patch: Partial<Pick<UserRecord, 'displayName' | 'passwordHash' | 'role' | 'disabled'>>
  ): Promise<AtomicAdminGuardResult<UserRecord>>
  deleteUserAtomic(id: string): Promise<AtomicAdminGuardResult<void>>

  createSession(input: {
    userId: string
    tokenHash: string
    deviceName: string
    platform: string
    clientName: string
    expiresAt: Date
  }): Promise<UserSessionRecord>
  findActiveSessionByTokenHash(tokenHash: string): Promise<(UserSessionRecord & { user: UserRecord }) | null>
  touchSession(id: string, now: Date): Promise<void>
  listSessionsByUser(userId: string): Promise<UserSessionRecord[]>
  findSessionById(id: string): Promise<UserSessionRecord | null>
  revokeSession(id: string, now: Date): Promise<void>
  revokeAllSessionsForUser(userId: string, now: Date): Promise<void>

  countPendingQuickConnects(now: Date): Promise<number>
  createQuickConnect(input: {
    secretHash: string
    code: string
    deviceName: string
    platform: string
    clientName: string
    expiresAt: Date
  }): Promise<QuickConnectRecord>
  findQuickConnectBySecretHash(secretHash: string): Promise<QuickConnectRecord | null>
  findQuickConnectByCode(code: string): Promise<QuickConnectRecord | null>
  updateQuickConnect(
    id: string,
    patch: Partial<Pick<QuickConnectRecord, 'status' | 'userId' | 'authorizedAt' | 'consumedAt'>>
  ): Promise<QuickConnectRecord>
  authorizeQuickConnectAtomic(params: { code: string; userId: string; now: Date }): Promise<QuickConnectAuthorizeResult>
  consumeQuickConnectAtomic(params: { secretHash: string; now: Date }): Promise<QuickConnectConsumeResult>
  purgeExpiredQuickConnects(now: Date): Promise<void>
}

export const prismaAuthStore: AuthStore = {
  countUsers: () => prisma.user.count(),
  countActiveAdmins: () => prisma.user.count({ where: { role: 'admin', disabled: false } }),
  findUserById: (id) => prisma.user.findUnique({ where: { id } }),
  findUserByUsername: (username) => prisma.user.findUnique({ where: { username } }),
  listUsers: () => prisma.user.findMany({ orderBy: [{ role: 'asc' }, { createdAt: 'asc' }] }),

  createInitialAdmin: async (input) => {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SETUP_ADVISORY_LOCK_ID})`
      const existing = await tx.user.count()
      if (existing > 0) return null
      return tx.user.create({
        data: {
          username: input.username,
          displayName: input.displayName,
          passwordHash: input.passwordHash,
          role: 'admin'
        }
      })
    })
  },

  createUser: (data) => prisma.user.create({ data }),

  updateUserAtomic: async (id, patch) => {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMIN_MUTATION_ADVISORY_LOCK_ID})`
      const existing = await tx.user.findUnique({ where: { id } })
      if (!existing) return { ok: false, reason: 'not_found' }

      const demotingOrDisablingAdmin =
        existing.role === 'admin' && !existing.disabled && (patch.role === 'member' || patch.disabled === true)
      if (demotingOrDisablingAdmin) {
        const activeAdmins = await tx.user.count({ where: { role: 'admin', disabled: false } })
        if (activeAdmins <= 1) return { ok: false, reason: 'last_admin' }
      }

      const updated = await tx.user.update({ where: { id }, data: patch })
      return { ok: true, value: updated }
    })
  },

  deleteUserAtomic: async (id) => {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMIN_MUTATION_ADVISORY_LOCK_ID})`
      const existing = await tx.user.findUnique({ where: { id } })
      if (!existing) return { ok: false, reason: 'not_found' }

      if (existing.role === 'admin' && !existing.disabled) {
        const activeAdmins = await tx.user.count({ where: { role: 'admin', disabled: false } })
        if (activeAdmins <= 1) return { ok: false, reason: 'last_admin' }
      }

      await tx.user.delete({ where: { id } })
      return { ok: true, value: undefined }
    })
  },

  createSession: (data) => prisma.userSession.create({ data }),
  findActiveSessionByTokenHash: async (tokenHash) => {
    const row = await prisma.userSession.findUnique({
      where: { tokenHash },
      include: { user: true }
    })
    if (!row || row.revokedAt !== null) return null
    return row
  },
  touchSession: async (id, now) => {
    await prisma.userSession.update({ where: { id }, data: { lastUsedAt: now } })
  },
  listSessionsByUser: (userId) =>
    prisma.userSession.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastUsedAt: 'desc' }
    }),
  findSessionById: (id) => prisma.userSession.findUnique({ where: { id } }),
  revokeSession: async (id, now) => {
    await prisma.userSession.update({ where: { id }, data: { revokedAt: now } })
  },
  revokeAllSessionsForUser: async (userId, now) => {
    await prisma.userSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } })
  },

  countPendingQuickConnects: (now) =>
    prisma.quickConnectRequest.count({
      where: { status: 'pending', expiresAt: { gt: now } }
    }),
  createQuickConnect: (data) => prisma.quickConnectRequest.create({ data }),
  findQuickConnectBySecretHash: (secretHash) => prisma.quickConnectRequest.findUnique({ where: { secretHash } }),
  findQuickConnectByCode: (code) => prisma.quickConnectRequest.findUnique({ where: { code } }),
  updateQuickConnect: (id, data) => prisma.quickConnectRequest.update({ where: { id }, data }),

  authorizeQuickConnectAtomic: async ({ code, userId, now }) => {
    const updated = await prisma.quickConnectRequest.updateMany({
      where: { code, status: 'pending', expiresAt: { gt: now } },
      data: { status: 'authorized', userId, authorizedAt: now }
    })
    const row = await prisma.quickConnectRequest.findUnique({ where: { code } })
    if (!row) return { ok: false, reason: 'not_found' }
    if (updated.count === 1) return { ok: true, record: row }
    if (row.expiresAt <= now) {
      if (row.status === 'pending') {
        await prisma.quickConnectRequest
          .updateMany({ where: { id: row.id, status: 'pending' }, data: { status: 'expired' } })
          .catch(() => {})
      }
      return { ok: false, reason: 'expired', status: 'expired' }
    }
    return { ok: false, reason: 'already_handled', status: row.status }
  },

  consumeQuickConnectAtomic: async ({ secretHash, now }) => {
    const updated = await prisma.quickConnectRequest.updateMany({
      where: { secretHash, status: 'authorized', expiresAt: { gt: now } },
      data: { status: 'consumed', consumedAt: now }
    })
    const row = await prisma.quickConnectRequest.findUnique({ where: { secretHash } })
    if (!row) return { ok: false, reason: 'not_found' }
    if (updated.count === 1) return { ok: true, record: row }
    if (row.expiresAt <= now) {
      if (row.status === 'pending') {
        await prisma.quickConnectRequest
          .updateMany({ where: { id: row.id, status: 'pending' }, data: { status: 'expired' } })
          .catch(() => {})
      }
      return { ok: false, reason: 'expired', status: 'expired' }
    }
    if (row.status === 'pending') return { ok: false, reason: 'pending', status: 'pending' }
    return { ok: false, reason: 'already_handled', status: row.status }
  },

  purgeExpiredQuickConnects: async (now) => {
    const cutoff = new Date(now.getTime() - 30 * 60 * 1000)
    await prisma.quickConnectRequest.deleteMany({ where: { expiresAt: { lt: cutoff } } })
  }
}

let activeStore: AuthStore = prismaAuthStore
const storeChangeListeners: Array<() => void> = []

export function onAuthStoreChange(listener: () => void): void {
  storeChangeListeners.push(listener)
}

export function getAuthStore(): AuthStore {
  return activeStore
}

export function setAuthStoreForTests(store: AuthStore | null): void {
  activeStore = store ?? prismaAuthStore
  for (const listener of storeChangeListeners) {
    listener()
  }
}

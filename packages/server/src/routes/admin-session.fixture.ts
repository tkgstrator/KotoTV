// Signed-in admin for DB-backed route tests that exercise the real app with auth enforced (requires DATABASE_URL).
// The user is a real row because routes store its id in foreign keys such as createdByUserId.
import { afterAll, beforeAll } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { issueSession } from '@server/services/auth-service'
import { setAuthStoreForTests } from '@server/services/auth-store'

/** Register the shared hooks and return `app.request` bound to the admin. Call it once at the top of a test file. */
export function setupAdminSession(): (path: string, init?: RequestInit) => Promise<Response> {
  const originalAuthMode = env.AUTH_MODE
  let userId: string | null = null
  let token = ''

  beforeAll(async () => {
    env.AUTH_MODE = 'required'
    const admin = await prisma.user.create({
      data: { username: `test-admin-${randomUUID()}`, displayName: 'Test Admin', passwordHash: 'unused', role: 'admin' }
    })
    userId = admin.id
    // Selects the Prisma store and drops the cached "has users" flag, which direct writes do not invalidate.
    setAuthStoreForTests(null)
    token = (await issueSession({ user: admin, deviceName: 'Test', platform: 'test', clientName: 'bun test' })).token
  })

  afterAll(async () => {
    env.AUTH_MODE = originalAuthMode
    // Sessions go with the user (onDelete: Cascade).
    if (userId) await prisma.user.deleteMany({ where: { id: userId } })
    setAuthStoreForTests(null)
  })

  return async (path, init) => {
    const headers = new Headers(init?.headers)
    headers.set('Authorization', `Bearer ${token}`)
    return app.request(path, { ...init, headers })
  }
}

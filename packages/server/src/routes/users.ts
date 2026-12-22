import { zValidator } from '@hono/zod-validator'
import { type AuthVariables, requireAdmin } from '@server/lib/auth-middleware'
import { withSanitizedDbErrors } from '@server/lib/db-errors'
import { CreateUserRequestSchema, UpdateUserRequestSchema, UserListResponseSchema } from '@server/schemas/auth.dto'
import {
  hashPassword,
  invalidateUserCountCache,
  serializeAdminUser,
  serializeUser
} from '@server/services/auth-service'
import { getAuthStore } from '@server/services/auth-store'
import { streamManager } from '@server/services/stream-manager'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'

const UserIdParamSchema = z.object({
  id: z.string().uuid()
})

const usersRoute = new Hono<{ Variables: AuthVariables }>()
  .get('/', async (c) => {
    requireAdmin(c)
    const users = await getAuthStore().listUsers()
    const body = UserListResponseSchema.parse({
      users: users.map(serializeAdminUser)
    })
    return c.json(body)
  })

  .post('/', zValidator('json', CreateUserRequestSchema), async (c) => {
    requireAdmin(c)
    const input = c.req.valid('json')
    const store = getAuthStore()
    const normalizedUsername = input.username.toLowerCase()

    const existing = await store.findUserByUsername(normalizedUsername)
    if (existing) {
      throw new HTTPException(409, { message: 'username already exists' })
    }

    const passwordHash = await hashPassword(input.password)
    const created = await store.createUser({
      username: normalizedUsername,
      displayName: input.displayName,
      passwordHash,
      role: input.role
    })
    invalidateUserCountCache()

    return c.json(serializeUser(created), 201)
  })

  .patch('/:id', zValidator('param', UserIdParamSchema), zValidator('json', UpdateUserRequestSchema), async (c) => {
    requireAdmin(c)
    const { id } = c.req.valid('param')
    const patch = c.req.valid('json')
    const store = getAuthStore()

    const existing = await store.findUserById(id)
    if (!existing) {
      throw new HTTPException(404, { message: 'user not found' })
    }

    const nextPasswordHash = patch.password ? await hashPassword(patch.password) : undefined
    const result = await withSanitizedDbErrors('users.update', () =>
      store.updateUserAtomic(id, {
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        ...(nextPasswordHash !== undefined ? { passwordHash: nextPasswordHash } : {}),
        ...(patch.role !== undefined ? { role: patch.role } : {}),
        ...(patch.disabled !== undefined ? { disabled: patch.disabled } : {}),
        ...(patch.email !== undefined ? { email: patch.email } : {})
      })
    )

    if (!result.ok) {
      switch (result.reason) {
        case 'not_found':
          throw new HTTPException(404, { message: 'user not found' })
        case 'email_taken':
          throw new HTTPException(409, { message: 'email already in use' })
        case 'email_not_allowed':
          throw new HTTPException(400, { message: 'email can only be set on an active member' })
        case 'last_admin':
          throw new HTTPException(400, { message: 'at least one active admin must remain' })
      }
    }

    if (result.accessRevoked) streamManager.revokeUserLeases(id)

    return c.json(serializeUser(result.value))
  })

  .delete('/:id', zValidator('param', UserIdParamSchema), async (c) => {
    const auth = requireAdmin(c)
    const { id } = c.req.valid('param')
    const store = getAuthStore()

    if (id === auth.user.id) {
      throw new HTTPException(400, { message: 'cannot delete currently authenticated admin' })
    }

    const result = await store.deleteUserAtomic(id)
    if (!result.ok) {
      if (result.reason === 'not_found') {
        throw new HTTPException(404, { message: 'user not found' })
      }
      throw new HTTPException(400, { message: 'at least one active admin must remain' })
    }
    invalidateUserCountCache()
    streamManager.revokeUserLeases(id)

    return new Response(null, { status: 204 })
  })

export default usersRoute

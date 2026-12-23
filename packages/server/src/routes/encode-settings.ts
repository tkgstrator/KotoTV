import { zValidator } from '@hono/zod-validator'
import { type AuthVariables, requireAdminIfEnforced } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import {
  ENCODE_CONCURRENCY_MAX,
  ENCODE_CONCURRENCY_MIN,
  type EncodeSettingsResponse,
  UpdateEncodeSettingsSchema
} from '@server/schemas/encode-settings.dto'
import { activeEncodeJobCount, triggerEncodeDrain } from '@server/services/encode-queue'
import {
  ensureServerSettingsLoaded,
  getEncodeConcurrency,
  setEncodeConcurrency
} from '@server/services/server-settings'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'

/** Admin-only (when auth is enforced), checked before body validation so members never see 400s. */
const adminGuard = createMiddleware<{ Variables: AuthVariables }>(async (c, next) => {
  requireAdminIfEnforced(c)
  await next()
})

function buildResponse(): EncodeSettingsResponse {
  return {
    concurrency: getEncodeConcurrency(),
    envDefault: env.ENCODE_CONCURRENCY,
    min: ENCODE_CONCURRENCY_MIN,
    max: ENCODE_CONCURRENCY_MAX,
    runningCount: activeEncodeJobCount()
  }
}

export const encodeSettingsRoute = new Hono<{ Variables: AuthVariables }>()
  .get('/', adminGuard, async (c) => {
    await ensureServerSettingsLoaded()
    return c.json(buildResponse())
  })
  .patch('/', adminGuard, zValidator('json', UpdateEncodeSettingsSchema), async (c) => {
    const { concurrency } = c.req.valid('json')
    const { previous } = await setEncodeConcurrency(concurrency)
    // Raising the limit fills the new slots immediately; lowering it never aborts running jobs.
    if (concurrency > previous) triggerEncodeDrain()
    return c.json(buildResponse())
  })

export default encodeSettingsRoute

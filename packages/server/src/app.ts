import { existsSync } from 'node:fs'
import path from 'node:path'
import { accessHostGuard } from '@server/lib/access-host-guard'
import { type AuthVariables, authMiddleware } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import { logger as pinoLogger } from '@server/lib/logger'
import authRoute from '@server/routes/auth'
import channelsRoute from '@server/routes/channels'
import { encodeJobsRoute } from '@server/routes/encode-jobs'
import encodeProfilesRoute from '@server/routes/encode-profiles'
import encodeSettingsRoute from '@server/routes/encode-settings'
import programsRoute from '@server/routes/programs'
import recordingRulesRoute from '@server/routes/recording-rules'
import recordingsRoute from '@server/routes/recordings'
import { healthRoute, readyRoute, statusRoute, versionRoute } from '@server/routes/status'
import streamsRoute from '@server/routes/streams'
import usersRoute from '@server/routes/users'
import { Hono } from 'hono'
import { serveStatic } from 'hono/bun'
import { HTTPException } from 'hono/http-exception'
import { requestId } from 'hono/request-id'

const clientDistDir = env.CLIENT_DIST_DIR ?? path.resolve(import.meta.dir, '../../client/dist')
const clientIndexHtml = path.join(clientDistDir, 'index.html')
const hasBuiltClient = existsSync(clientIndexHtml)

const apiApp = new Hono<{ Variables: AuthVariables }>()
  .use('*', requestId())
  .use('*', async (c, next) => {
    const start = Date.now()
    await next()
    pinoLogger.info({
      requestId: c.get('requestId'),
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Date.now() - start
    })
  })
  // Before auth, API and static routes: the public sign-in host must not reach any of them.
  .use('*', accessHostGuard)
  .use('/api/*', authMiddleware)
  .onError((err, c) => {
    const rid = c.get('requestId')
    if (err instanceof HTTPException) {
      return c.json({ error: { code: err.status, message: err.message }, requestId: rid }, err.status)
    }
    pinoLogger.error({ err, requestId: rid }, 'unhandled error')
    return c.json({ error: { code: 500, message: 'internal server error' }, requestId: rid }, 500)
  })
  .route('/api/auth', authRoute)
  .route('/api/users', usersRoute)
  .route('/api/status', statusRoute)
  .route('/api/ready', readyRoute)
  .route('/api/health', healthRoute)
  .route('/api/version', versionRoute)
  .route('/api/channels', channelsRoute)
  .route('/api/programs', programsRoute)
  .route('/api/streams', streamsRoute)
  .route('/api/recordings', recordingsRoute)
  .route('/api/recording-rules', recordingRulesRoute)
  .route('/api/encode-profiles', encodeProfilesRoute)
  .route('/api/encode-jobs', encodeJobsRoute)
  .route('/api/encode-settings', encodeSettingsRoute)
  .all('/api/*', (c) => {
    return c.json(
      { error: { code: 'NOT_FOUND', message: 'API endpoint not found' }, requestId: c.get('requestId') },
      404
    )
  })

if (hasBuiltClient) {
  apiApp.use('/*', serveStatic({ root: clientDistDir }))
  apiApp.get('*', async (c) => {
    return c.html(await Bun.file(clientIndexHtml).text())
  })
}

export const app = apiApp
export type AppType = typeof apiApp

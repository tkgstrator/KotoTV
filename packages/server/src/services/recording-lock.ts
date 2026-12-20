// Single-instance guard: a PostgreSQL session advisory lock held on a dedicated pinned pg.Client
// (Prisma's pooled connections give no session affinity) for the recording manager's lifetime, so a
// duplicate server instance fails fast instead of appending to the same `.tmp.ts` files.

import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { Client } from 'pg'

export const RECORDING_MANAGER_ADVISORY_LOCK_ID = 7349123410n

const recLogger = logger.child({ module: 'recording-manager' })

// ---------------------------------------------------------------------------

let lockClient: Client | null = null
let releasingLock = false
let bypassLock = false

/** Acquire the session advisory lock on a dedicated pinned connection. Throws when another instance holds it. */
export async function acquireRecordingManagerLock(onLockLost?: () => void): Promise<void> {
  if (bypassLock || lockClient) return
  releasingLock = false
  const client = new Client({ connectionString: env.DATABASE_URL })
  let lostHandled = false
  const handleLoss = (reason: string, err?: unknown) => {
    if (releasingLock || lostHandled || lockClient !== client) return
    lostHandled = true
    lockClient = null
    recLogger.fatal({ err, reason }, 'recording manager advisory lock lost unexpectedly; failing closed')
    onLockLost?.()
  }
  client.on('error', (err) => handleLoss('connection_error', err))
  client.on('end', () => handleLoss('connection_ended'))
  await client.connect()
  try {
    const res = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [
      RECORDING_MANAGER_ADVISORY_LOCK_ID.toString()
    ])
    if (res.rows[0]?.locked !== true) {
      throw new Error('recording manager advisory lock is held by another server instance')
    }
  } catch (err) {
    releasingLock = true
    await client.end().catch(() => {})
    releasingLock = false
    throw err
  }
  lockClient = client
}

export async function releaseRecordingManagerLock(): Promise<void> {
  const client = lockClient
  lockClient = null
  if (!client) return
  releasingLock = true
  try {
    await client.query('SELECT pg_advisory_unlock($1)', [RECORDING_MANAGER_ADVISORY_LOCK_ID.toString()])
  } catch (err) {
    recLogger.warn({ err }, 'failed to release recording manager advisory lock')
  } finally {
    await client.end().catch(() => {})
    releasingLock = false
  }
}

export function _setAdvisoryLockBypassForTests(bypass: boolean): void {
  bypassLock = bypass
}

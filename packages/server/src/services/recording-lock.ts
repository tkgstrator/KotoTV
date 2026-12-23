// Single-instance guard: a PostgreSQL session advisory lock held on a dedicated pinned pg.Client
// (Prisma's pooled connections give no session affinity) for the recording manager's lifetime, so a
// duplicate server instance fails fast instead of appending to the same `.tmp.ts` files.
//
// Leader fencing (Phase 2): every leader-scoped subsystem (recording-manager, epg-sync, mirakc-sse,
// rule-matcher, encode-queue) checks `isLeaderLockHeld()` and captures `getLeaderGeneration()` before
// side effects; the generation is bumped on every acquire, release and unexpected loss, so work
// started under an older generation can detect it lost leadership. Stop hooks may be registered
// before the lock is acquired. On unexpected loss every hook AND the acquirer's own `stopOnLoss`
// (recording writers) start together, immediately after the synchronous fence, bounded by ONE timeout;
// `onLockLost` runs only after that bounded run.

import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { Client } from 'pg'

export const RECORDING_MANAGER_ADVISORY_LOCK_ID = 7349123410n

const recLogger = logger.child({ module: 'recording-manager' })

// ---------------------------------------------------------------------------

let lockClient: Client | null = null
let releasingLock = false
let bypassLock = false
let lockHeld = false
let leaderGeneration = 0

export const LEADER_STOP_HOOK_TIMEOUT_MS = 5_000

type LeaderStopHook = () => Promise<void> | void
const stopHooks = new Set<LeaderStopHook>()
let stopHooksRun: Promise<void> | null = null

/** Monotonic fencing token: changes whenever leadership is (re)acquired, released or lost. */
export function getLeaderGeneration(): number {
  return leaderGeneration
}

/** True while this process holds the leader advisory lock (or the test bypass is "acquired"). */
export function isLeaderLockHeld(): boolean {
  return lockHeld
}

/** Register a hook to stop a leader-scoped subsystem on lock loss. Returns an idempotent unregister. */
export function registerLeaderStopHook(fn: LeaderStopHook): () => void {
  stopHooks.add(fn)
  return () => {
    stopHooks.delete(fn)
  }
}

/**
 * Run every registered stop hook (plus `extra`) concurrently, bounded by `timeoutMs` overall. Never
 * rejects. Single-flight: concurrent callers share the same run.
 */
export function runLeaderStopHooks(
  timeoutMs = LEADER_STOP_HOOK_TIMEOUT_MS,
  extra: readonly LeaderStopHook[] = []
): Promise<void> {
  if (stopHooksRun) return stopHooksRun
  const hooks = [...stopHooks, ...extra]
  let timer: ReturnType<typeof setTimeout> | undefined
  const all = Promise.allSettled(hooks.map((fn) => Promise.resolve().then(fn))).then((results) => {
    for (const res of results) {
      if (res.status === 'rejected') recLogger.error({ err: res.reason }, 'leader stop hook failed')
    }
  })
  const bounded = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      recLogger.error({ timeoutMs, hooks: hooks.length }, 'leader stop hooks timed out')
      resolve()
    }, timeoutMs)
    timer.unref?.()
  })
  stopHooksRun = Promise.race([all, bounded]).finally(() => {
    if (timer) clearTimeout(timer)
    stopHooksRun = null
  })
  return stopHooksRun
}

function fenceLeadership(held: boolean): void {
  lockHeld = held
  leaderGeneration += 1
}

/**
 * Acquire the session advisory lock on a dedicated pinned connection. Throws when another instance holds
 * it. On unexpected loss, `stopOnLoss` runs in parallel with the leader stop hooks (never after them).
 */
export async function acquireRecordingManagerLock(onLockLost?: () => void, stopOnLoss?: LeaderStopHook): Promise<void> {
  if (lockClient) return
  if (bypassLock) {
    if (!lockHeld) fenceLeadership(true)
    return
  }
  releasingLock = false
  const client = new Client({ connectionString: env.DATABASE_URL })
  let lostHandled = false
  const handleLoss = (reason: string, err?: unknown) => {
    if (releasingLock || lostHandled || lockClient !== client) return
    lostHandled = true
    lockClient = null
    // Synchronous fencing first: in-flight leader work observes the loss before any await.
    fenceLeadership(false)
    recLogger.fatal({ err, reason }, 'recording manager advisory lock lost unexpectedly; failing closed')
    void runLeaderStopHooks(LEADER_STOP_HOOK_TIMEOUT_MS, stopOnLoss ? [stopOnLoss] : []).finally(() => onLockLost?.())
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
  fenceLeadership(true)
}

/** Release the advisory lock. Graceful shutdown must call this strictly LAST (after draining leader work). */
export async function releaseRecordingManagerLock(): Promise<void> {
  if (lockHeld) fenceLeadership(false)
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

/** Test-only: drop registered stop hooks and reset leadership state (generation stays monotonic). */
export function _resetLeaderStateForTests(): void {
  stopHooks.clear()
  stopHooksRun = null
  if (lockHeld && !lockClient) fenceLeadership(false)
}

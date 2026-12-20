import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { env } from '@server/lib/config'
import { assertEpgLeader } from '@server/services/epg-sync'
import {
  _resetLeaderStateForTests,
  _setAdvisoryLockBypassForTests,
  acquireRecordingManagerLock,
  getLeaderGeneration,
  isLeaderLockHeld,
  RECORDING_MANAGER_ADVISORY_LOCK_ID,
  registerLeaderStopHook,
  releaseRecordingManagerLock
} from '@server/services/recording-lock'
import { Client } from 'pg'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Kill the backend holding the leader advisory lock (simulates a dropped pinned connection). */
async function terminateLockBackend(): Promise<number> {
  const admin = new Client({ connectionString: env.DATABASE_URL })
  await admin.connect()
  try {
    const res = await admin.query<{ pid: number }>(
      `SELECT pg_terminate_backend(pid), pid FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND ((classid::bigint << 32) | objid::bigint) = $1::bigint`,
      [RECORDING_MANAGER_ADVISORY_LOCK_ID.toString()]
    )
    return res.rowCount ?? 0
  } finally {
    await admin.end()
  }
}

beforeEach(async () => {
  // Other suites may leave the test bypass on (or a bypassed "lock" held): this test needs a real lock.
  _setAdvisoryLockBypassForTests(false)
  await releaseRecordingManagerLock()
  _resetLeaderStateForTests()
})

afterEach(async () => {
  await releaseRecordingManagerLock()
  _resetLeaderStateForTests()
})

describe('unexpected advisory lock loss', () => {
  test('fences synchronously and runs the recording stop IN PARALLEL with every leader stop hook', async () => {
    const events: string[] = []
    let releaseSlowHook: () => void = () => {}
    const slowHook = new Promise<void>((resolve) => {
      releaseSlowHook = resolve
    })
    registerLeaderStopHook(async () => {
      events.push('epg:start')
      await slowHook
      events.push('epg:end')
    })
    let lost: () => void = () => {}
    const lostCalled = new Promise<void>((resolve) => {
      lost = resolve
    })
    await acquireRecordingManagerLock(
      () => {
        events.push('lost')
        lost()
      },
      async () => {
        events.push('recording:stop')
      }
    )
    const gen = getLeaderGeneration()
    expect(isLeaderLockHeld()).toBe(true)
    expect(() => assertEpgLeader(gen)).not.toThrow()

    expect(await terminateLockBackend()).toBe(1)
    for (let i = 0; i < 200 && !events.includes('recording:stop'); i++) await sleep(10)

    expect(isLeaderLockHeld()).toBe(false)
    expect(getLeaderGeneration()).toBeGreaterThan(gen)
    expect(() => assertEpgLeader(gen)).toThrow('leader_lock_lost') // stale EPG commits are fenced
    // Writers were stopped while the slow hook was still running (no serial wait behind other hooks).
    expect(events).toEqual(['epg:start', 'recording:stop'])
    releaseSlowHook()
    await lostCalled
    expect(events).toEqual(['epg:start', 'recording:stop', 'epg:end', 'lost'])
  })
})

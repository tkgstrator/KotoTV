import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import { _setBootDepsForTests } from '@server/services/stream-boot'
import {
  _resetStreamManagerForTests,
  _setStreamDepsForTests,
  _streamStateForTests,
  _watchdogScanForTests,
  streamManager
} from '@server/services/stream-manager'
import type { TranscoderHandle } from '@server/services/transcoder'

type MutableEnv = {
  RECORDINGS_DIR: string
  AUTH_MODE: string
  MAX_VOD_SESSIONS: number
  HLS_ACCESS_TIMEOUT_MS: number
  VOD_ACCESS_TIMEOUT_MS: number
  VOD_IDLE_KILL_MS: number
  VOD_REVIVAL_MAX_TTL_MS: number
}
const menv = env as unknown as MutableEnv
const saved = { ...menv }

const REC_A = '11111111-1111-4111-8111-111111111111'
const REC_B = '22222222-2222-4222-8222-222222222222'
const REC_C = '33333333-3333-4333-8333-333333333333'
const OWNER = { userId: 'user-1', authSessionId: 'auth-1' }

let root: string
let recFile: string
let spawnCount = 0
const exits: Array<(code: number) => void> = []

function fakeHandle(): TranscoderHandle {
  let code: number | null = null
  let resolveExit: (c: number) => void = () => {}
  const exited = new Promise<number>((resolve) => {
    resolveExit = (c) => {
      code = c
      resolve(c)
    }
  })
  exits.push(resolveExit)
  return {
    abort: async () => resolveExit(137),
    exited,
    hasExited: () => code !== null,
    getExitCode: () => code,
    waitForPlaylist: async () => {},
    getStats: () => ({ frame: 0, fps: 0, bitrateKbps: 0, droppedFrames: 0, updatedAt: 0 })
  }
}

async function markComplete(recordingId: string): Promise<void> {
  const dir = path.join(root, '.hls-cache', recordingId)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, '.complete'), 'x')
  await writeFile(path.join(dir, 'playlist.m3u8'), '#EXTM3U')
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false
  )
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type AuthState = { sessionOk: boolean; userDisabled: boolean; sessionExpired: boolean }
let auth: AuthState
let dbRecording: { status: string; filePath: string | null } | null

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kototv-vod-'))
  recFile = path.join(root, 'rec.ts')
  await writeFile(recFile, 'data')
})

afterAll(async () => {
  Object.assign(menv, saved)
  await rm(root, { recursive: true, force: true })
})

function installDeps(): void {
  _setStreamDepsForTests({
    authValidator: {
      isEnforced: async () => true,
      findSessionById: async (id) =>
        auth.sessionOk
          ? ({
              id,
              userId: 'user-1',
              revokedAt: null,
              expiresAt: new Date(Date.now() + (auth.sessionExpired ? -1000 : 3_600_000))
            } as never)
          : null,
      findUserById: async (id) => ({ id, disabled: auth.userDisabled }) as never
    },
    recordingLookup: async () => dbRecording
  })
}

beforeEach(async () => {
  Object.assign(menv, saved)
  menv.RECORDINGS_DIR = root
  menv.AUTH_MODE = 'required'
  menv.MAX_VOD_SESSIONS = 2
  spawnCount = 0
  exits.length = 0
  auth = { sessionOk: true, userDisabled: false, sessionExpired: false }
  dbRecording = { status: 'completed', filePath: recFile }
  await rm(path.join(root, '.hls-cache'), { recursive: true, force: true })
  _setBootDepsForTests({
    startFileTranscoder: () => {
      spawnCount++
      return fakeHandle()
    }
  })
  installDeps()
})

afterEach(async () => {
  await _resetStreamManagerForTests()
  _setBootDepsForTests(null)
})

describe('VOD timeouts & cache preservation', () => {
  test('live timeout is shorter than VOD: VOD lease survives HLS_ACCESS_TIMEOUT_MS', async () => {
    menv.HLS_ACCESS_TIMEOUT_MS = 20
    menv.VOD_ACCESS_TIMEOUT_MS = 10_000
    await markComplete(REC_A)
    const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER)
    await sleep(60)
    await _watchdogScanForTests()
    expect(streamManager.getSessionHandle(sessionId)).not.toBeNull()
  })

  test('completed VOD cache is preserved when the lease expires at VOD_ACCESS_TIMEOUT_MS', async () => {
    menv.VOD_ACCESS_TIMEOUT_MS = 20
    await markComplete(REC_A)
    const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER)
    await sleep(60)
    await _watchdogScanForTests()
    expect(_streamStateForTests().sessions).toBe(0)
    expect(streamManager.getSessionHandle(sessionId)).toBeNull()
    expect(await exists(path.join(root, '.hls-cache', REC_A, '.complete'))).toBe(true)
    expect(_streamStateForTests().expiredVodLeases).toBe(1)
  })

  test('drained in-progress VOD is stopped by VOD_IDLE_KILL_MS, not the watchdog', async () => {
    menv.VOD_IDLE_KILL_MS = 40
    menv.HLS_ACCESS_TIMEOUT_MS = 1
    menv.VOD_ACCESS_TIMEOUT_MS = 10_000
    const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER)
    streamManager.release(sessionId)
    await sleep(15)
    await _watchdogScanForTests()
    expect(_streamStateForTests().sessions).toBe(1) // still within the idle-kill grace
    await sleep(80)
    expect(_streamStateForTests().sessions).toBe(0)
    expect(await exists(path.join(root, '.hls-cache', REC_A))).toBe(false) // incomplete cache removed
  })

  test('transcode finishing writes .complete and keeps the cache', async () => {
    const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER)
    exits[0]?.(0)
    await sleep(20)
    expect(await exists(path.join(root, '.hls-cache', REC_A, '.complete'))).toBe(true)
    streamManager.release(sessionId)
    expect(_streamStateForTests().sessions).toBe(0)
    expect(await exists(path.join(root, '.hls-cache', REC_A, '.complete'))).toBe(true)
  })
})

describe('acquireRecording coalescing & MAX_VOD_SESSIONS', () => {
  test('concurrent acquires coalesce onto one boot (registered before the async cache probe)', async () => {
    const p1 = streamManager.acquireRecording(REC_A, recFile, OWNER)
    expect(_streamStateForTests().pending).toBe(1) // synchronous registration
    const p2 = streamManager.acquireRecording(REC_A, recFile, OWNER)
    const p3 = streamManager.acquireRecording(REC_A, recFile, OWNER)
    const [a, b, c] = await Promise.all([p1, p2, p3])
    expect(spawnCount).toBe(1)
    expect(new Set([a.sessionId, b.sessionId, c.sessionId]).size).toBe(3)
    expect(_streamStateForTests().sessions).toBe(1)
    expect(_streamStateForTests().vodTranscodes).toBe(1)
  })

  test('rejects with max_vod_sessions_reached but still serves .complete cache hits', async () => {
    menv.MAX_VOD_SESSIONS = 1
    await streamManager.acquireRecording(REC_A, recFile, OWNER)
    await expect(streamManager.acquireRecording(REC_B, recFile, OWNER)).rejects.toThrow('max_vod_sessions_reached')
    await markComplete(REC_C)
    const cached = await streamManager.acquireRecording(REC_C, recFile, OWNER)
    expect(cached.sessionId).toBeTruthy()
    expect(spawnCount).toBe(1)
  })

  test('parallel distinct recordings never exceed the cap', async () => {
    menv.MAX_VOD_SESSIONS = 1
    const results = await Promise.allSettled([
      streamManager.acquireRecording(REC_A, recFile, OWNER),
      streamManager.acquireRecording(REC_B, recFile, OWNER)
    ])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(spawnCount).toBe(1)
  })
})

async function expireLease(): Promise<string> {
  menv.VOD_ACCESS_TIMEOUT_MS = 10
  await markComplete(REC_A)
  const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER)
  await sleep(30)
  await _watchdogScanForTests()
  expect(_streamStateForTests().expiredVodLeases).toBe(1)
  menv.VOD_ACCESS_TIMEOUT_MS = 10_000
  return sessionId
}

describe('expired VOD lease revival', () => {
  test('revives with the same lease id, restarts the watchdog, and is single-flight', async () => {
    const leaseId = await expireLease()
    await _watchdogScanForTests() // no sessions left -> watchdog stops itself
    expect(_streamStateForTests().watchdogRunning).toBe(false)
    const [h1, h2] = await Promise.all([
      streamManager.resolveOrReviveSessionHandle(leaseId),
      streamManager.resolveOrReviveSessionHandle(leaseId)
    ])
    expect(h1).not.toBeNull()
    expect(h2).not.toBeNull()
    expect(_streamStateForTests().leases).toBe(1)
    expect(_streamStateForTests().expiredVodLeases).toBe(0)
    expect(_streamStateForTests().watchdogRunning).toBe(true)
    expect(streamManager.getSessionHandle(leaseId)).not.toBeNull()
  })

  test('revival TTL is capped by VOD_REVIVAL_MAX_TTL_MS', async () => {
    menv.VOD_REVIVAL_MAX_TTL_MS = 30
    const leaseId = await expireLease()
    await sleep(60)
    expect(await streamManager.resolveOrReviveSessionHandle(leaseId)).toBeNull()
    expect(_streamStateForTests().expiredVodLeases).toBe(0)
  })

  test.each([
    ['release(leaseId)', (id: string) => streamManager.release(id)],
    ['revokeUserLeases', () => streamManager.revokeUserLeases('user-1')],
    ['revokeAuthSessionLeases', () => streamManager.revokeAuthSessionLeases('auth-1')]
  ])('returns null after %s', async (_name, revoke) => {
    const leaseId = await expireLease()
    revoke(leaseId)
    expect(_streamStateForTests().expiredVodLeases).toBe(0)
    expect(await streamManager.resolveOrReviveSessionHandle(leaseId)).toBeNull()
  })

  test('returns null after invalidateRecordingCache and removes the cache directory', async () => {
    const leaseId = await expireLease()
    await streamManager.invalidateRecordingCache(REC_A)
    expect(await exists(path.join(root, '.hls-cache', REC_A))).toBe(false)
    expect(await streamManager.resolveOrReviveSessionHandle(leaseId)).toBeNull()
  })

  test('returns null for a revoked/expired auth session or disabled user', async () => {
    for (const mutate of [
      () => {
        auth.sessionOk = false
      },
      () => {
        auth.sessionExpired = true
      },
      () => {
        auth.userDisabled = true
      }
    ]) {
      auth = { sessionOk: true, userDisabled: false, sessionExpired: false }
      const leaseId = await expireLease()
      mutate()
      expect(await streamManager.resolveOrReviveSessionHandle(leaseId)).toBeNull()
      await _resetStreamManagerForTests()
      installDeps()
    }
  })

  test('returns null when the DB recording was deleted, is not completed, or lost its file', async () => {
    for (const row of [null, { status: 'recording', filePath: recFile }, { status: 'completed', filePath: null }]) {
      dbRecording = { status: 'completed', filePath: recFile }
      const leaseId = await expireLease()
      dbRecording = row
      expect(await streamManager.resolveOrReviveSessionHandle(leaseId)).toBeNull()
      await _resetStreamManagerForTests()
      installDeps()
    }
  })

  test('returns null when the file path escapes RECORDINGS_DIR', async () => {
    const leaseId = await expireLease()
    dbRecording = { status: 'completed', filePath: '/etc/hosts' }
    expect(await streamManager.resolveOrReviveSessionHandle(leaseId)).toBeNull()
  })

  test('concurrent revocation mid-revival wins (revocationGen)', async () => {
    const leaseId = await expireLease()
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    _setStreamDepsForTests({
      recordingLookup: async () => {
        await gate
        return dbRecording
      }
    })
    const revival = streamManager.resolveOrReviveSessionHandle(leaseId)
    await sleep(5)
    streamManager.revokeUserLeases('user-1')
    release()
    expect(await revival).toBeNull()
    expect(streamManager.getSessionHandle(leaseId)).toBeNull()
  })

  test('invalidateRecordingCache racing an in-flight revival leaves no lease behind', async () => {
    const leaseId = await expireLease()
    const revival = streamManager.resolveOrReviveSessionHandle(leaseId)
    await streamManager.invalidateRecordingCache(REC_A)
    expect(await revival).toBeNull()
    expect(streamManager.getSessionHandle(leaseId)).toBeNull()
    expect(_streamStateForTests().leases).toBe(0)
  })

  test('caps the expired lease stash at 500 entries', async () => {
    menv.VOD_ACCESS_TIMEOUT_MS = 5
    menv.MAX_VOD_SESSIONS = 32
    await markComplete(REC_A)
    for (let i = 0; i < 510; i++) await streamManager.acquireRecording(REC_A, recFile, OWNER)
    await sleep(20)
    await _watchdogScanForTests()
    expect(_streamStateForTests().expiredVodLeases).toBe(500)
  })
})

describe('invalidateRecordingCache', () => {
  test('tears down active sessions, leases and the cache directory', async () => {
    const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER)
    const before = streamManager.recordingGeneration(REC_A)
    const otherBefore = streamManager.recordingGeneration(REC_B)
    await streamManager.invalidateRecordingCache(REC_A)
    expect(streamManager.recordingGeneration(REC_A)).toBeGreaterThan(before)
    expect(streamManager.recordingGeneration(REC_B)).toBe(otherBefore) // per-recording, never global
    expect(_streamStateForTests().sessions).toBe(0)
    expect(streamManager.getSessionHandle(sessionId)).toBeNull()
    expect(await exists(path.join(root, '.hls-cache', REC_A))).toBe(false)
  })

  test('is a safe no-op for unknown recordings', async () => {
    await streamManager.invalidateRecordingCache(REC_B)
    expect(_streamStateForTests().sessions).toBe(0)
  })
})

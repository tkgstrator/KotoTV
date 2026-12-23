import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import { _setBootDepsForTests } from '@server/services/stream-boot'
import { _resetStreamManagerForTests, _streamStateForTests, streamManager } from '@server/services/stream-manager'
import type { TranscoderHandle } from '@server/services/transcoder'

type MutableEnv = { RECORDINGS_DIR: string; AUTH_MODE: string; MAX_VOD_SESSIONS: number }
const menv = env as unknown as MutableEnv
const saved = { ...menv }

const REC_A = '11111111-1111-4111-8111-111111111111'
const REC_B = '22222222-2222-4222-8222-222222222222'
const REC_C = '33333333-3333-4333-8333-333333333333'
const OWNER = { userId: 'user-1', authSessionId: 'auth-1' }
const OTHER = { userId: 'user-2', authSessionId: 'auth-2' }

let root: string
let recFile: string
/** Exit code getter per spawned fake FFmpeg (null while running). */
let codes: Array<() => number | null> = []
/** Gate for `waitForPlaylist` so a boot can be held in flight. */
let playlistGate: Promise<void> = Promise.resolve()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Capture a rejection eagerly (no unhandled rejection while the test awaits something else). */
const settle = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: Error) => e.message
  )

function fakeHandle(): TranscoderHandle {
  let code: number | null = null
  let resolveExit: (c: number) => void = () => {}
  const exited = new Promise<number>((resolve) => {
    resolveExit = (c) => {
      if (code !== null) return
      code = c
      resolve(c)
    }
  })
  codes.push(() => code)
  return {
    abort: async () => resolveExit(137),
    exited,
    hasExited: () => code !== null,
    getExitCode: () => code,
    waitForPlaylist: () => playlistGate,
    getStats: () => ({ frame: 0, fps: 0, bitrateKbps: 0, droppedFrames: 0, updatedAt: 0 })
  }
}

function holdPlaylist(): () => void {
  let open: () => void = () => {}
  playlistGate = new Promise<void>((resolve) => {
    open = resolve
  })
  return open
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kototv-admission-'))
  recFile = path.join(root, 'rec.ts')
  await writeFile(recFile, 'data')
})

afterAll(async () => {
  Object.assign(menv, saved)
  await rm(root, { recursive: true, force: true })
})

beforeEach(async () => {
  Object.assign(menv, saved, { RECORDINGS_DIR: root, AUTH_MODE: 'disabled', MAX_VOD_SESSIONS: 4 })
  codes = []
  playlistGate = Promise.resolve()
  await rm(path.join(root, '.hls-cache'), { recursive: true, force: true })
  _setBootDepsForTests({ startFileTranscoder: fakeHandle })
})

afterEach(async () => {
  playlistGate = Promise.resolve()
  await _resetStreamManagerForTests()
  _setBootDepsForTests(null)
})

describe('scoped admission fences', () => {
  test('releasing / revoking an unrelated lease never fails an in-flight boot of another recording', async () => {
    const other = await streamManager.acquireRecording(REC_B, recFile, OTHER)
    const open = holdPlaylist()
    const boot = streamManager.acquireRecording(REC_A, recFile, OWNER)
    await sleep(10)
    expect(codes).toHaveLength(2)
    streamManager.release(other.sessionId)
    streamManager.revokeUserLeases(OTHER.userId)
    streamManager.revokeAuthSessionLeases(OTHER.authSessionId)
    await streamManager.invalidateRecordingCache(REC_C)
    open()
    const lease = await boot
    expect(streamManager.getSessionHandle(lease.sessionId)).not.toBeNull()
  })

  test('revoking the admitting owner mid-boot fails it and kills the zero-viewer transcode', async () => {
    const open = holdPlaylist()
    const boot = settle(streamManager.acquireRecording(REC_A, recFile, OWNER))
    await sleep(10)
    streamManager.revokeAuthSessionLeases(OWNER.authSessionId)
    open()
    expect(await boot).toBe('lease_revoked')
    await sleep(20)
    expect(_streamStateForTests().sessions).toBe(0)
    expect(codes[0]?.()).toBe(137) // FFmpeg aborted, not orphaned
  })

  test('a coalesced viewer still gets the session when only the other owner was revoked', async () => {
    const open = holdPlaylist()
    const revoked = settle(streamManager.acquireRecording(REC_A, recFile, OWNER))
    const kept = streamManager.acquireRecording(REC_A, recFile, OTHER)
    await sleep(10)
    streamManager.revokeUserLeases(OWNER.userId)
    open()
    expect(await revoked).toBe('lease_revoked')
    const lease = await kept
    await sleep(20)
    expect(streamManager.getSessionHandle(lease.sessionId)).not.toBeNull()
    expect(codes).toHaveLength(1)
    expect(codes[0]?.()).toBeNull()
  })
})

describe('source revalidation before spawn', () => {
  test('a stale route-captured generation fails before any FFmpeg spawn', async () => {
    const expectedGen = streamManager.recordingGeneration(REC_A)
    await streamManager.invalidateRecordingCache(REC_A) // e.g. encode swap after the route's DB read
    const result = await settle(streamManager.acquireRecording(REC_A, recFile, OWNER, { expectedGen }))
    expect(result).toBe('recording_invalidated')
    expect(codes).toHaveLength(0)
  })

  test('an invalidation racing the boot (before spawn) never spawns FFmpeg on the stale source', async () => {
    const boot = settle(streamManager.acquireRecording(REC_A, recFile, OWNER))
    await streamManager.invalidateRecordingCache(REC_A)
    expect(await boot).toBe('recording_invalidated')
    expect(codes).toHaveLength(0)
    expect(_streamStateForTests().pending).toBe(0)
  })
})

describe('shutdownAll admission gate', () => {
  test('rejects new admissions, drains in-flight boots and kills sessions that finish during the drain', async () => {
    const running = await streamManager.acquireRecording(REC_B, recFile, OWNER)
    const open = holdPlaylist()
    const inFlight = settle(streamManager.acquireRecording(REC_A, recFile, OWNER))
    await sleep(10)
    let done = false
    const shutdown = streamManager.shutdownAll().then(() => {
      done = true
    })
    expect(await settle(streamManager.acquireRecording(REC_C, recFile, OWNER))).toBe('lease_revoked')
    expect(await streamManager.resolveOrReviveSessionHandle('unknown-lease')).toBeNull()
    await sleep(20)
    expect(done).toBe(false) // still draining the in-flight boot
    open()
    await shutdown
    expect(await inFlight).toBe('lease_revoked')
    expect(streamManager.getSessionHandle(running.sessionId)).toBeNull()
    expect(_streamStateForTests()).toMatchObject({ sessions: 0, pending: 0, leases: 0 })
    expect(codes.map((c) => c())).toEqual([137, 137]) // both FFmpeg processes aborted; REC_C never booted
  })
})

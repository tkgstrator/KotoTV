import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import { parseRecordingStreamBody } from '@server/routes/streams-recording'
import { _resetEncodeHooksForTests, registerEncodeHooks } from '@server/services/encode-hooks'
import { _setMediaProbeDepsForTests } from '@server/services/media-probe'
import { _setBootDepsForTests, chaseSessionKey, liveSessionKey, sessionKindOfKey } from '@server/services/stream-boot'
import { _setChaseDepsForTests } from '@server/services/stream-chase'
import { streamHooks } from '@server/services/stream-hooks'
import {
  _resetStreamManagerForTests,
  _setStreamDepsForTests,
  _streamStateForTests,
  _watchdogScanForTests,
  streamManager
} from '@server/services/stream-manager'
import { activeLiveSessionCount, byKey } from '@server/services/stream-state'
import {
  checkChaseHeadroomOnce,
  parseCacheDirName,
  vodCacheDirName,
  vodMarkerMatches
} from '@server/services/stream-storage'
import type { TranscoderHandle } from '@server/services/transcoder'
import { Hono } from 'hono'

type MutableEnv = Record<
  'RECORDINGS_DIR' | 'AUTH_MODE' | 'MAX_VOD_SESSIONS' | 'RECORDING_MIN_FREE_MB' | 'CHASE_FREE_MARGIN_MB',
  string | number
> & { VOD_ACCESS_TIMEOUT_MS: number }
const menv = env as unknown as MutableEnv
const saved = { ...menv }

const REC_A = '11111111-1111-4111-8111-111111111111'
const REC_B = '22222222-2222-4222-8222-222222222222'
const OWNER = { userId: 'user-1', authSessionId: 'auth-1' }
const SUB = { audioTrackIndex: 1, dualMonoMode: 'sub' } as const

let root: string
let recFile: string
let tmpFile: string
let spawns: Array<{ args: string[]; hasSource: boolean; exit: (c: number) => void }> = []
let tailerEnded = false
let tailerCancels = 0
let activityEvents = 0

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false
  )

function fakeSpawner(opts: { args: string[]; source?: ReadableStream<Uint8Array> }): TranscoderHandle {
  let code: number | null = null
  let resolveExit: (c: number) => void = () => {}
  const exited = new Promise<number>((resolve) => {
    resolveExit = (c) => {
      if (code !== null) return
      code = c
      resolve(c)
    }
  })
  spawns.push({ args: opts.args, hasSource: opts.source !== undefined, exit: resolveExit })
  return {
    abort: async () => resolveExit(255),
    exited,
    hasExited: () => code !== null,
    getExitCode: () => code,
    waitForPlaylist: async () => {},
    getStats: () => ({ frame: 0, fps: 0, bitrateKbps: 0, droppedFrames: 0, updatedAt: 0 })
  }
}

async function markComplete(dirName: string, marker = 'x'): Promise<void> {
  const dir = path.join(root, '.hls-cache', dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, '.complete'), marker)
  await writeFile(path.join(dir, 'playlist.m3u8'), '#EXTM3U')
}

const chaseDirs = () => readdir(path.join(root, '.hls-chase')).catch(() => [] as string[])

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kototv-chase-mgr-'))
  recFile = path.join(root, 'rec.ts')
  tmpFile = path.join(root, 'rec2.tmp.ts')
  await writeFile(recFile, 'data')
  await writeFile(tmpFile, '')
})

afterAll(async () => {
  Object.assign(menv, saved)
  await rm(root, { recursive: true, force: true })
})

beforeEach(async () => {
  Object.assign(menv, saved)
  Object.assign(menv, { RECORDINGS_DIR: root, AUTH_MODE: 'disabled', MAX_VOD_SESSIONS: 2, RECORDING_MIN_FREE_MB: 0 })
  spawns = []
  tailerEnded = false
  tailerCancels = 0
  activityEvents = 0
  await rm(path.join(root, '.hls-cache'), { recursive: true, force: true })
  await rm(path.join(root, '.hls-chase'), { recursive: true, force: true })
  _setBootDepsForTests({ startFileTranscoder: fakeSpawner })
  _setChaseDepsForTests({
    openTailer: async ({ tmpPath }) => {
      await stat(tmpPath) // ENOENT surfaces like the real tailer
      return {
        stream: new ReadableStream<Uint8Array>(),
        cancel: async () => {
          tailerCancels++
        },
        endedNaturally: () => tailerEnded,
        bytesDelivered: () => 0
      }
    }
  })
  _setStreamDepsForTests({ recordingLookup: async () => ({ status: 'completed', filePath: recFile }) })
  registerEncodeHooks({ notifyActivityChanged: () => activityEvents++ })
})

afterEach(async () => {
  await _resetStreamManagerForTests()
  _setBootDepsForTests(null)
  _setChaseDepsForTests(null)
  _setMediaProbeDepsForTests(null)
  _resetEncodeHooksForTests()
})

describe('session kinds', () => {
  test('sessionKindOfKey never classifies chase as live', () => {
    expect(sessionKindOfKey(chaseSessionKey(REC_A))).toBe('chase')
    expect(sessionKindOfKey(chaseSessionKey(REC_A, SUB))).toBe('chase')
    expect(sessionKindOfKey(`recording|${REC_A}`)).toBe('recording')
    expect(sessionKindOfKey(liveSessionKey('1024', 'avc', 'mid', 'hls', SUB))).toBe('live')
  })

  test('chase counts as a VOD transcode (MAX_VOD_SESSIONS) but never as live', async () => {
    menv.MAX_VOD_SESSIONS = 2
    const chase = await streamManager.acquireChase(REC_A, tmpFile, OWNER)
    expect(chase.playlistUrl).toContain(chase.sessionId)
    expect(activeLiveSessionCount()).toBe(0)
    expect(streamHooks.activeLiveCount()).toBe(0)
    expect(streamHooks.activeVodTranscodeCount()).toBe(1)
    await streamManager.acquireRecording(REC_B, recFile, OWNER)
    expect(_streamStateForTests().vodTranscodes).toBe(2)
    await expect(streamManager.acquireChase(REC_B, tmpFile, OWNER)).rejects.toThrow('max_vod_sessions_reached')
    expect(activityEvents).toBeGreaterThan(0)
  })

  test('concurrent chase acquires coalesce onto one FFmpeg fed from stdin', async () => {
    const [a, b] = await Promise.all([
      streamManager.acquireChase(REC_A, tmpFile, OWNER),
      streamManager.acquireChase(REC_A, tmpFile, OWNER)
    ])
    expect(a.sessionId).not.toBe(b.sessionId)
    expect(spawns).toHaveLength(1)
    expect(spawns[0]?.hasSource).toBe(true)
    expect(spawns[0]?.args).toContain('pipe:0')
  })

  test('missing tmp file rejects with ENOENT before spawning FFmpeg', async () => {
    await expect(streamManager.acquireChase(REC_A, path.join(root, 'gone.tmp.ts'), OWNER)).rejects.toMatchObject({
      code: 'ENOENT'
    })
    expect(spawns).toHaveLength(0)
    expect(_streamStateForTests().vodTranscodes).toBe(0)
  })
})

describe('.hls-chase isolation & lifecycle', () => {
  test('chase output lives in RECORDINGS_DIR/.hls-chase and is removed on release + kill', async () => {
    const { sessionId } = await streamManager.acquireChase(REC_A, tmpFile, OWNER)
    const handle = streamManager.getSessionHandle(sessionId)
    expect(handle?.outputDir.startsWith(path.join(root, '.hls-chase'))).toBe(true)
    expect(await chaseDirs()).toHaveLength(1)
    await streamManager.invalidateRecordingCache(REC_A)
    expect(await chaseDirs()).toHaveLength(0)
    expect(tailerCancels).toBe(0) // fake abort does not call cancelSource; real transcoder does
  })

  test('exit 0 after natural tailer EOF completes; last lease detach deletes the dir', async () => {
    const { sessionId } = await streamManager.acquireChase(REC_A, tmpFile, OWNER)
    tailerEnded = true
    spawns[0]?.exit(0)
    await sleep(10)
    expect(_streamStateForTests().vodTranscodes).toBe(0)
    expect(await chaseDirs()).toHaveLength(1) // still leased
    streamManager.release(sessionId)
    await sleep(10)
    expect(await chaseDirs()).toHaveLength(0)
    expect(_streamStateForTests().sessions).toBe(0)
  })

  test('exit 0 without natural EOF is treated as a failure (dir removed, no completion)', async () => {
    await streamManager.acquireChase(REC_A, tmpFile, OWNER)
    tailerEnded = false
    spawns[0]?.exit(0)
    await sleep(10)
    expect(_streamStateForTests().sessions).toBe(0)
    expect(await chaseDirs()).toHaveLength(0)
  })

  test('expired chase leases are never stashed for revival', async () => {
    menv.VOD_ACCESS_TIMEOUT_MS = 5
    await streamManager.acquireChase(REC_A, tmpFile, OWNER)
    await sleep(20)
    await _watchdogScanForTests()
    expect(_streamStateForTests().expiredVodLeases).toBe(0)
  })
})

describe('disk headroom', () => {
  test('refuses chase with chase_disk_low when free space < min + margin', async () => {
    Object.assign(menv, { RECORDING_MIN_FREE_MB: 900_000, CHASE_FREE_MARGIN_MB: 100_000 })
    await expect(streamManager.acquireChase(REC_A, tmpFile, OWNER)).rejects.toThrow('chase_disk_low')
    expect(spawns).toHaveLength(0)
    expect(_streamStateForTests().vodTranscodes).toBe(0)
  })

  test('low-disk monitor kills chase sessions first and leaves VOD alone', async () => {
    await streamManager.acquireChase(REC_A, tmpFile, OWNER)
    await streamManager.acquireRecording(REC_B, recFile, OWNER)
    Object.assign(menv, { RECORDING_MIN_FREE_MB: 900_000, CHASE_FREE_MARGIN_MB: 100_000 })
    await checkChaseHeadroomOnce()
    const kinds = [...byKey.values()].map((s) => s.kind)
    expect(kinds).toEqual(['recording'])
    expect(await chaseDirs()).toHaveLength(0)
  })
})

describe('VOD audio variants & .complete fingerprints', () => {
  test('variants use separate cache dirs and invalidation removes all of them', async () => {
    expect(vodCacheDirName(REC_A)).toBe(REC_A)
    expect(vodCacheDirName(REC_A, SUB)).toBe(`${REC_A}_a1_sub`)
    expect(parseCacheDirName(`${REC_A}_a1_sub`)).toEqual({ recordingId: REC_A, audio: SUB })
    await streamManager.acquireRecording(REC_A, recFile, OWNER)
    await streamManager.acquireRecording(REC_A, recFile, OWNER, { audio: SUB, enableAacDualMono: true })
    expect(spawns).toHaveLength(2)
    expect(spawns[1]?.args).toContain('-dual_mono_mode')
    expect(await exists(path.join(root, '.hls-cache', `${REC_A}_a1_sub`))).toBe(true)
    await markComplete(`${REC_A}_a0_main`)
    await streamManager.invalidateRecordingCache(REC_A)
    expect(await readdir(path.join(root, '.hls-cache'))).toEqual([])
  })

  test('JSON marker matching the source is a cache hit; a stale fingerprint forces a re-transcode', async () => {
    const st = await stat(recFile)
    const good = JSON.stringify({ v: 2, file: recFile, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) })
    await markComplete(REC_A, good)
    await streamManager.acquireRecording(REC_A, recFile, OWNER)
    expect(spawns).toHaveLength(0)
    await _resetStreamManagerForTests()

    await markComplete(REC_A, JSON.stringify({ v: 2, file: recFile, size: 1, mtimeMs: 1 }))
    await streamManager.acquireRecording(REC_A, recFile, OWNER)
    expect(spawns).toHaveLength(1)
    spawns[0]?.exit(0)
    await sleep(10)
    const marker = JSON.parse(await Bun.file(path.join(root, '.hls-cache', REC_A, '.complete')).text())
    expect(marker).toMatchObject({ v: 2, file: recFile, size: st.size })
  })

  test('a JSON marker never matches a missing / unverifiable caller fingerprint', () => {
    const json = JSON.stringify({ v: 2, file: recFile, size: 4, mtimeMs: 1 })
    expect(vodMarkerMatches(json, null)).toBe(false)
    expect(vodMarkerMatches(json, undefined)).toBe(false)
    expect(vodMarkerMatches('x', null)).toBe(true) // legacy Phase 1 marker
  })

  test('a chase admission with a stale route-captured generation never spawns FFmpeg', async () => {
    const expectedGen = streamManager.recordingGeneration(REC_A)
    await streamManager.invalidateRecordingCache(REC_A)
    await expect(streamManager.acquireChase(REC_A, tmpFile, OWNER, { expectedGen })).rejects.toThrow(
      'recording_invalidated'
    )
    expect(spawns).toHaveLength(0)
  })

  test('legacy non-JSON markers stay valid', async () => {
    await markComplete(REC_A, 'x')
    await streamManager.acquireRecording(REC_A, recFile, OWNER)
    expect(spawns).toHaveLength(0)
  })

  test('revival restores the exact audio variant', async () => {
    _setMediaProbeDepsForTests({
      ffprobe: async () => ({ streams: [{ codec_name: 'aac' }, { codec_name: 'aac', channels: 2 }] })
    })
    menv.VOD_ACCESS_TIMEOUT_MS = 5
    await markComplete(`${REC_A}_a1_sub`)
    const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER, { audio: SUB })
    await sleep(20)
    await _watchdogScanForTests()
    expect(_streamStateForTests().expiredVodLeases).toBe(1)
    menv.VOD_ACCESS_TIMEOUT_MS = 60_000
    const handle = await streamManager.resolveOrReviveSessionHandle(sessionId)
    expect(handle?.outputDir).toBe(path.join(root, '.hls-cache', `${REC_A}_a1_sub`))
  })
})

describe('admission barrier & lease accounting', () => {
  test('invalidateRecordingCacheIfIdle refuses while leased and runs once drained', async () => {
    let ran = 0
    const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER)
    expect(streamHooks.hasActiveRecordingLeases(REC_A)).toBe(true)
    expect(await streamHooks.invalidateRecordingCacheIfIdle(REC_A, async () => void ran++)).toBe(false)
    expect(ran).toBe(0)

    const drained: string[] = []
    const off = streamHooks.onRecordingLeasesDrained((id) => drained.push(id))
    streamManager.release(sessionId)
    spawns[0]?.exit(0)
    await sleep(20)
    expect(streamHooks.hasActiveRecordingLeases(REC_A)).toBe(false)
    expect(drained).toContain(REC_A)
    off()
    expect(await streamHooks.invalidateRecordingCacheIfIdle(REC_A, async () => void ran++)).toBe(true)
    expect(ran).toBe(1)
    expect(await exists(path.join(root, '.hls-cache', REC_A))).toBe(false)
  })

  test('an admission arriving during invalidation waits, then fails without booting a stale session', async () => {
    await streamManager.acquireRecording(REC_A, recFile, OWNER)
    const invalidation = streamManager.invalidateRecordingCache(REC_A)
    const admission = streamManager.acquireRecording(REC_A, recFile, OWNER)
    await invalidation
    await expect(admission).rejects.toThrow('recording_invalidated')
    expect(spawns).toHaveLength(1)
    expect(_streamStateForTests().sessions).toBe(0)
    expect(streamHooks.hasActiveRecordingLeases(REC_A)).toBe(false)
    // A fresh admission after the barrier boots normally.
    const lease = await streamManager.acquireRecording(REC_A, recFile, OWNER)
    expect(streamManager.getSessionHandle(lease.sessionId)).not.toBeNull()
  })

  test('pending chase boots count as active leases for the recording', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    _setChaseDepsForTests({
      openTailer: async () => {
        await gate
        return {
          stream: new ReadableStream(),
          cancel: async () => {},
          endedNaturally: () => false,
          bytesDelivered: () => 0
        }
      }
    })
    const p = streamManager.acquireChase(REC_A, tmpFile, OWNER)
    expect(streamHooks.hasActiveRecordingLeases(REC_A)).toBe(true)
    expect(streamHooks.activeVodTranscodeCount()).toBe(1)
    release()
    await p
  })
})

describe('drain re-fire & bodyless compatibility', () => {
  test('a drain listener that re-enters the barrier (failing onIdle) fires a bounded number of times', async () => {
    let fires = 0
    const off = streamHooks.onRecordingLeasesDrained((id) => {
      fires++
      void streamHooks
        .invalidateRecordingCacheIfIdle(id, async () => {
          throw new Error('EACCES')
        })
        .catch(() => {})
    })
    const { sessionId } = await streamManager.acquireRecording(REC_A, recFile, OWNER)
    streamManager.release(sessionId)
    spawns[0]?.exit(0)
    await sleep(50)
    off()
    expect(fires).toBeGreaterThan(0)
    expect(fires).toBeLessThanOrEqual(3)
  })

  test('POST body is optional; malformed or out-of-schema bodies are rejected', async () => {
    const app = new Hono().post('/', async (c) => c.json({ parsed: await parseRecordingStreamBody(c as never) }))
    const post = async (init: RequestInit) =>
      ((await (await app.request('/', { method: 'POST', ...init })).json()) as { parsed: unknown }).parsed
    const defaults = { audioTrackIndex: 0, dualMonoMode: 'both' }
    expect(await post({})).toEqual(defaults)
    expect(await post({ body: '{}', headers: { 'Content-Type': 'application/json' } })).toEqual(defaults)
    expect(await post({ body: '{"audioTrackIndex":1,"dualMonoMode":"sub"}' })).toEqual(SUB)
    expect(await post({ body: '{"audioTrackIndex":99}' })).toBeNull()
    expect(await post({ body: '{bad' })).toBeNull()
  })
})

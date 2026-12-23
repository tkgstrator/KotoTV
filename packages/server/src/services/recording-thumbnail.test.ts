import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import type { RecordingEvent } from '@server/schemas/recording.dto'
import {
  _resetThumbnailServiceForTests,
  _setThumbnailDepsForTests,
  _thumbnailServiceStateForTests,
  canonicalThumbnailUrl,
  ensureRecordingThumbnail,
  markThumbnailServiceStopping,
  resolveSafeRecordingFilePath,
  resolveSafeThumbnailPath,
  startThumbnailBackfill,
  stopThumbnailService,
  type ThumbnailProcess,
  type ThumbnailRecordingInput
} from '@server/services/recording-thumbnail'

const HAS_FFMPEG = Bun.which('ffmpeg') !== null
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read width/height from the first SOF marker of a baseline/progressive JPEG. */
function jpegDimensions(buf: Uint8Array): { width: number; height: number } | null {
  let i = 2
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null
    const marker = buf[i + 1] ?? 0
    const len = ((buf[i + 2] ?? 0) << 8) | (buf[i + 3] ?? 0)
    if (marker >= 0xc0 && marker <= 0xc2) {
      const height = ((buf[i + 5] ?? 0) << 8) | (buf[i + 6] ?? 0)
      const width = ((buf[i + 7] ?? 0) << 8) | (buf[i + 8] ?? 0)
      return { width, height }
    }
    i += 2 + len
  }
  return null
}

/** Interlaced 1440x1080 MPEG-2 TS with SAR 4:3 (DAR 16:9), like ISDB-T broadcasts. */
async function makeSyntheticTs(outPath: string, durationSec: number): Promise<void> {
  const proc = Bun.spawn(
    [
      'ffmpeg',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=1440x1080:rate=30000/1001:duration=${durationSec}`,
      '-vf',
      'setsar=4/3,setfield=tff',
      '-c:v',
      'mpeg2video',
      '-flags',
      '+ilme+ildct',
      '-field_order',
      'tt',
      '-b:v',
      '4M',
      '-f',
      'mpegts',
      outPath
    ],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' }
  )
  const code = await proc.exited
  if (code !== 0) throw new Error(`synthetic ts generation failed: ${await new Response(proc.stderr).text()}`)
}

type FakeBehaviour = (args: string[]) => { exitCode: number; output?: Uint8Array | null; delayMs?: number }

/** Fake spawn: writes `output` to the ffmpeg output path (last arg) and exits. Records every call. */
function fakeSpawn(behaviour: FakeBehaviour) {
  const calls: string[][] = []
  const spawn = (cmd: string[]): ThumbnailProcess => {
    const args = cmd.slice(1)
    calls.push(args)
    const { exitCode, output, delayMs } = behaviour(args)
    let settle: (code: number) => void = () => {}
    const exited = new Promise<number>((resolve) => {
      settle = resolve
    })
    const timer = setTimeout(async () => {
      if (output) await writeFile(args.at(-1) as string, output)
      settle(exitCode)
    }, delayMs ?? 0)
    return {
      exited,
      stderr: null,
      kill: () => {
        clearTimeout(timer)
        settle(143)
      }
    }
  }
  return { spawn, calls }
}

function seekOf(args: string[]): number {
  const idx = args.indexOf('-ss')
  return idx === -1 ? 0 : Number(args[idx + 1])
}

// ---------------------------------------------------------------------------
// Fixture state
// ---------------------------------------------------------------------------

const originalRecordingsDir = env.RECORDINGS_DIR
let rootDir = ''
let recDir = ''
let outsideDir = ''
let updates: { id: string; url: string }[] = []
let events: RecordingEvent[] = []

function baseDeps() {
  return {
    updateThumbnailUrl: async (id: string, url: string) => {
      updates.push({ id, url })
      return 1
    },
    emit: (event: RecordingEvent) => {
      events.push(event)
    },
    listCompletedRecordings: async () => [] as ThumbnailRecordingInput[]
  }
}

function rec(filePath: string, durationSec: number | null = 30, id = randomUUID()): ThumbnailRecordingInput {
  return { id, filePath, durationSec, status: 'completed', thumbnailUrl: null }
}

async function writeSource(name: string, bytes: Uint8Array = new Uint8Array([0x47, 1, 2, 3])): Promise<string> {
  const p = path.join(recDir, name)
  await writeFile(p, bytes)
  return p
}

beforeAll(async () => {
  // realpath: macOS /var -> /private/var, so expected paths match resolved ones.
  rootDir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-thumb-')))
})

afterAll(async () => {
  env.RECORDINGS_DIR = originalRecordingsDir
  _resetThumbnailServiceForTests()
  await rm(rootDir, { recursive: true, force: true })
})

beforeEach(async () => {
  _resetThumbnailServiceForTests()
  recDir = path.join(rootDir, randomUUID())
  outsideDir = path.join(rootDir, `${randomUUID()}-outside`)
  await mkdir(recDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  env.RECORDINGS_DIR = recDir
  updates = []
  events = []
})

afterEach(() => {
  _resetThumbnailServiceForTests()
})

// ---------------------------------------------------------------------------
// URL + path safety
// ---------------------------------------------------------------------------

describe('canonicalThumbnailUrl', () => {
  test('appends floored ?v= when a version is given', () => {
    expect(canonicalThumbnailUrl('abc', 1234.9)).toBe('/api/recordings/abc/thumbnail?v=1234')
    expect(canonicalThumbnailUrl('abc')).toBe('/api/recordings/abc/thumbnail')
  })
})

describe('path safety', () => {
  test('accepts non-empty .ts/.mp4 inside RECORDINGS_DIR', async () => {
    const ts = await writeSource('a.ts')
    const mp4 = await writeSource('b.MP4')
    expect(await resolveSafeRecordingFilePath(ts)).toBe(ts)
    expect(await resolveSafeRecordingFilePath(mp4)).not.toBeNull()
  })

  test('rejects wrong extension, empty files and missing files', async () => {
    const txt = await writeSource('a.txt')
    const empty = await writeSource('empty.ts', new Uint8Array())
    expect(await resolveSafeRecordingFilePath(txt)).toBeNull()
    expect(await resolveSafeRecordingFilePath(empty)).toBeNull()
    expect(await resolveSafeRecordingFilePath(path.join(recDir, 'missing.ts'))).toBeNull()
  })

  test('rejects ../ traversal and symlink escapes', async () => {
    const outside = path.join(outsideDir, 'secret.ts')
    await writeFile(outside, 'x')
    await writeFile(path.join(outsideDir, 'secret_thumb.jpg'), JPEG_BYTES)
    const traversal = path.join(recDir, '..', path.basename(outsideDir), 'secret.ts')
    const link = path.join(recDir, 'link.ts')
    await symlink(outside, link)
    await symlink(path.join(outsideDir, 'secret_thumb.jpg'), path.join(recDir, 'link2_thumb.jpg'))

    expect(await resolveSafeRecordingFilePath(outside)).toBeNull()
    expect(await resolveSafeRecordingFilePath(traversal)).toBeNull()
    expect(await resolveSafeRecordingFilePath(link)).toBeNull()
    expect(await resolveSafeThumbnailPath(traversal)).toBeNull()
    expect(await resolveSafeThumbnailPath(path.join(recDir, 'link2.ts'))).toBeNull()

    const { spawn, calls } = fakeSpawn(() => ({ exitCode: 0, output: JPEG_BYTES }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    expect(await ensureRecordingThumbnail(rec(link))).toBeNull()
    expect(await ensureRecordingThumbnail(rec(traversal))).toBeNull()
    expect(calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Real FFmpeg integration
// ---------------------------------------------------------------------------

describe.skipIf(!HAS_FFMPEG)('ffmpeg integration', () => {
  let fixtureTs = ''

  beforeAll(async () => {
    fixtureTs = path.join(rootDir, 'fixture-src.ts')
    await makeSyntheticTs(fixtureTs, 4)
  }, 60_000)

  async function stageFixture(name: string): Promise<string> {
    const dest = path.join(recDir, name)
    await writeFile(dest, await readFile(fixtureTs))
    return dest
  }

  test('extracts a 640x360 JPEG from interlaced anamorphic MPEG-2 TS and persists ?v= URL', async () => {
    const src = await stageFixture('show.ts')
    const calls: string[][] = []
    _setThumbnailDepsForTests({
      ...baseDeps(),
      spawn: (cmd) => {
        calls.push(cmd.slice(1))
        return Bun.spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
      }
    })
    const recording = rec(src, 4)

    const thumb = await ensureRecordingThumbnail(recording)
    expect(thumb).toBe(path.join(recDir, 'show_thumb.jpg'))
    expect(calls).toHaveLength(1)
    expect(seekOf(calls[0] ?? [])).toBe(1)

    const bytes = new Uint8Array(await readFile(thumb as string))
    expect(bytes[0]).toBe(0xff)
    expect(bytes[1]).toBe(0xd8)
    expect(jpegDimensions(bytes)).toEqual({ width: 640, height: 360 })

    const leftovers = (await readdir(recDir)).filter((n) => n.endsWith('.tmp.jpg'))
    expect(leftovers).toEqual([])

    expect(updates).toHaveLength(1)
    expect(updates[0]?.url).toMatch(new RegExp(`^/api/recordings/${recording.id}/thumbnail\\?v=\\d+$`))
    expect(events).toEqual([
      { type: 'thumbnail-ready', recordingId: recording.id, thumbnailUrl: updates[0]?.url ?? '' }
    ])
  }, 30_000)

  test('seek past EOF (exit 0, zero frames) falls back to seek 0', async () => {
    const src = await stageFixture('overshoot.ts')
    const calls: string[][] = []
    _setThumbnailDepsForTests({
      ...baseDeps(),
      spawn: (cmd) => {
        calls.push(cmd.slice(1))
        return Bun.spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' })
      }
    })

    const thumb = await ensureRecordingThumbnail(rec(src, 3600))
    expect(thumb).not.toBeNull()
    expect(calls.map(seekOf)).toEqual([60, 0])
    expect(updates).toHaveLength(1)
    expect((await readdir(recDir)).filter((n) => n.endsWith('.tmp.jpg'))).toEqual([])
  }, 30_000)

  test('corrupt input fails both attempts, leaves no files and records cooldown', async () => {
    const src = await writeSource('garbage.ts', new Uint8Array(4096).fill(0x13))
    const recording = rec(src, 600)
    const thumb = await ensureRecordingThumbnail(recording)
    expect(thumb).toBeNull()
    expect(updates).toHaveLength(0)
    expect((await readdir(recDir)).sort()).toEqual(['garbage.ts'])
    expect(_thumbnailServiceStateForTests().cooldownIds).toEqual([recording.id])
  }, 30_000)
})

// ---------------------------------------------------------------------------
// Fallback, cooldown, single-flight, priority (fake spawn)
// ---------------------------------------------------------------------------

describe('extraction control flow', () => {
  test('falls back to seek 0 when the first attempt yields no frame', async () => {
    const src = await writeSource('a.ts')
    const { spawn, calls } = fakeSpawn((args) => ({ exitCode: 0, output: seekOf(args) > 0 ? null : JPEG_BYTES }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })

    expect(await ensureRecordingThumbnail(rec(src, 900))).not.toBeNull()
    expect(calls.map(seekOf)).toEqual([60, 0])
    expect(updates).toHaveLength(1)
  })

  test('short recordings skip the seek entirely', async () => {
    const src = await writeSource('short.ts')
    const { spawn, calls } = fakeSpawn(() => ({ exitCode: 0, output: JPEG_BYTES }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    expect(await ensureRecordingThumbnail(rec(src, 3))).not.toBeNull()
    expect(calls.map(seekOf)).toEqual([0])
  })

  test('non-JPEG output is rejected before rename', async () => {
    const src = await writeSource('png.ts')
    const { spawn, calls } = fakeSpawn(() => ({ exitCode: 0, output: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    expect(await ensureRecordingThumbnail(rec(src, 900))).toBeNull()
    expect(calls).toHaveLength(2)
    expect((await readdir(recDir)).sort()).toEqual(['png.ts'])
  })

  test('both attempts failing sets no thumbnailUrl and cools down until the source changes', async () => {
    const src = await writeSource('b.ts')
    let succeed = false
    const { spawn, calls } = fakeSpawn(() => ({ exitCode: succeed ? 0 : 1, output: succeed ? JPEG_BYTES : null }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    const recording = rec(src, 900)

    expect(await ensureRecordingThumbnail(recording)).toBeNull()
    expect(calls).toHaveLength(2)
    expect(updates).toHaveLength(0)
    expect(events).toHaveLength(0)

    // Cooldown: no re-spawn while the file is unchanged.
    expect(await ensureRecordingThumbnail(recording)).toBeNull()
    expect(calls).toHaveLength(2)

    // mtime change evicts the cooldown entry.
    succeed = true
    const future = new Date(Date.now() + 60_000)
    await utimes(src, future, future)
    expect(await ensureRecordingThumbnail(recording)).not.toBeNull()
    expect(calls).toHaveLength(3)
    expect(_thumbnailServiceStateForTests().cooldownIds).toEqual([])
  })

  test('concurrent calls for the same recording spawn ffmpeg once', async () => {
    const src = await writeSource('c.ts')
    const { spawn, calls } = fakeSpawn(() => ({ exitCode: 0, output: JPEG_BYTES, delayMs: 50 }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    const recording = rec(src, 2)

    const results = await Promise.all([
      ensureRecordingThumbnail(recording),
      ensureRecordingThumbnail(recording),
      ensureRecordingThumbnail(recording, { priority: 'background' })
    ])
    expect(calls).toHaveLength(1)
    expect(new Set(results).size).toBe(1)
    expect(results[0]).not.toBeNull()
    expect(updates).toHaveLength(1)
  })

  test('emitEvent: false persists without emitting SSE', async () => {
    const src = await writeSource('quiet.ts')
    const { spawn } = fakeSpawn(() => ({ exitCode: 0, output: JPEG_BYTES }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    expect(await ensureRecordingThumbnail(rec(src, 2), { emitEvent: false })).not.toBeNull()
    expect(updates).toHaveLength(1)
    expect(events).toHaveLength(0)
  })

  test('interactive requests jump ahead of queued background work', async () => {
    const order: string[] = []
    const { spawn } = fakeSpawn((args) => {
      order.push(path.basename(args[args.indexOf('-i') + 1] ?? ''))
      return { exitCode: 0, output: JPEG_BYTES, delayMs: 40 }
    })
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    const busy1 = await writeSource('busy1.ts')
    const busy2 = await writeSource('busy2.ts')
    const bg = await writeSource('bg.ts')
    const ui = await writeSource('ui.ts')

    const jobs = [
      ensureRecordingThumbnail(rec(busy1, 2), { priority: 'background' }),
      ensureRecordingThumbnail(rec(busy2, 2), { priority: 'background' })
    ]
    await Bun.sleep(5)
    jobs.push(ensureRecordingThumbnail(rec(bg, 2), { priority: 'background' }))
    await Bun.sleep(5)
    jobs.push(ensureRecordingThumbnail(rec(ui, 2), { priority: 'interactive' }))
    await Promise.all(jobs)

    expect(order.slice(0, 2).sort()).toEqual(['busy1.ts', 'busy2.ts'])
    expect(order.slice(2)).toEqual(['ui.ts', 'bg.ts'])
  })

  test('markThumbnailServiceStopping blocks new spawns', async () => {
    const src = await writeSource('d.ts')
    const { spawn, calls } = fakeSpawn(() => ({ exitCode: 0, output: JPEG_BYTES }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    markThumbnailServiceStopping()
    expect(await ensureRecordingThumbnail(rec(src, 2))).toBeNull()
    expect(calls).toHaveLength(0)
  })

  test('stopThumbnailService kills in-flight ffmpeg without recording a cooldown', async () => {
    const src = await writeSource('e.ts')
    const { spawn, calls } = fakeSpawn(() => ({ exitCode: 0, output: JPEG_BYTES, delayMs: 10_000 }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn })
    const recording = rec(src, 900)
    const job = ensureRecordingThumbnail(recording)
    await Bun.sleep(10)

    const started = Date.now()
    await stopThumbnailService()
    expect(await job).toBeNull()
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(calls).toHaveLength(1)
    expect(_thumbnailServiceStateForTests().cooldownIds).toEqual([])
    expect((await readdir(recDir)).sort()).toEqual(['e.ts'])
  })
})

// ---------------------------------------------------------------------------
// Startup backfill
// ---------------------------------------------------------------------------

describe('startThumbnailBackfill', () => {
  test('repairs URLs for existing thumbnails, generates missing ones and skips missing sources', async () => {
    const withThumb = rec(await writeSource('has-thumb.ts'), 30)
    await writeFile(path.join(recDir, 'has-thumb_thumb.jpg'), JPEG_BYTES)
    const upToDate = rec(await writeSource('ok.ts'), 30)
    await writeFile(path.join(recDir, 'ok_thumb.jpg'), JPEG_BYTES)
    upToDate.thumbnailUrl = canonicalThumbnailUrl(upToDate.id, 123)
    const needsGen = rec(await writeSource('needs-gen.ts'), 30)
    const missing = rec(path.join(recDir, 'gone.ts'), 30)
    missing.thumbnailUrl = canonicalThumbnailUrl(missing.id, 1)

    const { spawn, calls } = fakeSpawn(() => ({ exitCode: 0, output: JPEG_BYTES }))
    _setThumbnailDepsForTests({
      ...baseDeps(),
      spawn,
      listCompletedRecordings: async () => [withThumb, upToDate, needsGen, missing]
    })

    await startThumbnailBackfill()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.[calls[0].indexOf('-i') + 1]).toEndWith('needs-gen.ts')
    expect(updates.map((u) => u.id)).toEqual([withThumb.id, needsGen.id])
    for (const u of updates) expect(u.url).toMatch(/\?v=\d+$/)
    expect(events.map((e) => (e.type === 'thumbnail-ready' ? e.recordingId : null))).toEqual([
      withThumb.id,
      needsGen.id
    ])
  })

  test('does nothing when RECORDINGS_DIR is empty or unreadable', async () => {
    let listed = 0
    _setThumbnailDepsForTests({
      ...baseDeps(),
      listCompletedRecordings: async () => {
        listed += 1
        return []
      }
    })
    await startThumbnailBackfill()
    env.RECORDINGS_DIR = path.join(rootDir, 'does-not-exist')
    await startThumbnailBackfill()
    expect(listed).toBe(0)
    expect(updates).toHaveLength(0)
  })

  test('stops processing rows after stopThumbnailService()', async () => {
    const rows: ThumbnailRecordingInput[] = []
    for (let i = 0; i < 5; i++) rows.push(rec(await writeSource(`many-${i}.ts`), 30))
    const { spawn, calls } = fakeSpawn(() => ({ exitCode: 0, output: JPEG_BYTES, delayMs: 5_000 }))
    _setThumbnailDepsForTests({ ...baseDeps(), spawn, listCompletedRecordings: async () => rows })

    const backfill = startThumbnailBackfill()
    while (calls.length === 0) await Bun.sleep(5)
    await stopThumbnailService()
    await backfill

    expect(calls).toHaveLength(1)
    expect(updates).toHaveLength(0)
    expect((await readdir(recDir)).filter((n) => n.endsWith('.jpg'))).toEqual([])
  })
})

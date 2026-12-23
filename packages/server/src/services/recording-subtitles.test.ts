import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runFfmpegCapture } from '@server/lib/ffmpeg-capture'
import { ASS_CUES, HAS_FFMPEG, SRT_CUES, writeSubtitledMkv } from '@server/routes/subtitle-media.fixture'
import {
  _setSubtitleDepsForTests,
  buildSubtitleArgs,
  loadSubtitleCues,
  parseSubtitleTracks,
  probeSubtitleTracks
} from '@server/services/recording-subtitles'

const REC = '11111111-1111-4111-8111-111111111111'
const ONE_CUE = '1\n00:00:01,000 --> 00:00:02,000\nx\n\n'

let root: string
let mkv: string
let stub: string

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kototv-subs-'))
  mkv = path.join(root, 'real.mkv')
  stub = path.join(root, 'stub.mkv')
  if (HAS_FFMPEG) await writeSubtitledMkv(mkv)
  await writeFile(stub, 'not a matroska file')
})

afterAll(() => rm(root, { recursive: true, force: true }))
afterEach(() => _setSubtitleDepsForTests(null))

describe.skipIf(!HAS_FFMPEG)('with real ffmpeg', () => {
  test('lists text tracks and extracts ASS and SRT as plain text', async () => {
    expect(await probeSubtitleTracks(REC, mkv)).toEqual([
      { index: 0, language: 'jpn', title: '字幕' },
      { index: 1, language: 'eng', title: null }
    ])
    expect(await loadSubtitleCues(REC, mkv, 0)).toEqual(ASS_CUES)
    expect(await loadSubtitleCues(REC, mkv, 1)).toEqual(SRT_CUES)
  })

  test('an unreadable file resolves to null instead of throwing', async () => {
    expect(await probeSubtitleTracks(REC, stub)).toBeNull()
    expect(await loadSubtitleCues(REC, stub, 0)).toBeNull()
    expect(await loadSubtitleCues(REC, path.join(root, 'gone.mkv'), 0)).toBeNull()
  })

  test('output size and run time are bounded', async () => {
    const run = (limits: { timeoutMs: number; maxBytes: number }, args: string[]) =>
      runFfmpegCapture(args, limits).then(
        () => 'ok',
        (err: { code?: string }) => err.code
      )
    expect(await run({ timeoutMs: 10_000, maxBytes: 8 }, buildSubtitleArgs(mkv, 0))).toBe('output_too_large')
    const endless = ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'anullsrc', '-f', 'null', '-']
    expect(await run({ timeoutMs: 200, maxBytes: 1024 }, endless)).toBe('timeout')
  })
})

test('bitmap tracks are skipped without renumbering the text tracks', () => {
  const streams = ['hdmv_pgs_subtitle', 'ass', 'arib_caption', 'subrip'].map((codec_name) => ({ codec_name }))
  expect(parseSubtitleTracks({ streams }).map((t) => t.index)).toEqual([1, 3])
  expect(parseSubtitleTracks({})).toEqual([])
})

test('.ts and .mp4 have no tracks and are never probed', async () => {
  let probes = 0
  _setSubtitleDepsForTests({
    ffprobe: async () => {
      probes++
      return {}
    }
  })
  expect(await probeSubtitleTracks(REC, '/rec/old.mp4')).toEqual([])
  expect(await probeSubtitleTracks(REC, '/rec/live.tmp.ts')).toEqual([])
  expect(probes).toBe(0)
})

test('concurrent requests share one extraction, and its result is cached until the file changes', async () => {
  let runs = 0
  _setSubtitleDepsForTests({
    extractSrt: async () => {
      runs++
      await Bun.sleep(10)
      return ONE_CUE
    }
  })
  const file = path.join(root, 'cache.mkv')
  await writeFile(file, 'v1')
  await Promise.all([loadSubtitleCues(REC, file, 0), loadSubtitleCues(REC, file, 0)])
  await loadSubtitleCues(REC, file, 0)
  expect(runs).toBe(1)
  await writeFile(file, 'version 2')
  await loadSubtitleCues(REC, file, 0)
  expect(runs).toBe(2)
})

test('a failed extraction is retried, not cached', async () => {
  let runs = 0
  _setSubtitleDepsForTests({
    extractSrt: async () => {
      if (runs++ === 0) throw new Error('boom')
      return ONE_CUE
    }
  })
  expect(await loadSubtitleCues(REC, stub, 0)).toBeNull()
  expect(await loadSubtitleCues(REC, stub, 0)).toHaveLength(1)
})

test('a slow extraction gives up on the request but finishes for the retry', async () => {
  let runs = 0
  _setSubtitleDepsForTests({
    requestWaitMs: 5,
    extractSrt: async () => {
      runs++
      await Bun.sleep(40)
      return ONE_CUE
    }
  })
  expect(await loadSubtitleCues(REC, stub, 0)).toBeNull()
  await Bun.sleep(60)
  expect(await loadSubtitleCues(REC, stub, 0)).toHaveLength(1)
  expect(runs).toBe(1)
})

test('at most 2 extractions run at once and the queue is bounded', async () => {
  let active = 0
  let peak = 0
  _setSubtitleDepsForTests({
    extractSrt: async () => {
      peak = Math.max(peak, ++active)
      await Bun.sleep(5)
      active--
      return ONE_CUE
    }
  })
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => loadSubtitleCues(REC, stub, i)))
  expect(peak).toBe(2)
  expect(results.filter((r) => r === null)).toHaveLength(2)
})

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  brokenStatementPayload,
  drcsStatementPayload,
  managementPayload,
  statementPayload,
  type TimedPayload
} from '@server/lib/arib-caption.fixture'
import {
  buildCaptionTs,
  type CaptionExtraction,
  extractAribCaptions,
  normalizeAss,
  planCaptionTracks
} from '@server/lib/arib-caption-ass'
import { scanCaptionPes } from '@server/lib/arib-caption-scan'
import { buildPat, buildPmt, TsWriter } from '@server/lib/ts-writer'

const START = 1000
const DURATION = 60
const at = (sec: number, payload: Uint8Array): TimedPayload => ({ pts: Math.round((START + sec) * 90_000), payload })
const never = new AbortController().signal

let dir = ''
let seq = 0

/** One caption PID (0x130, 0x131, ...) per argument. */
function captionStream(...streams: Array<readonly TimedPayload[]>): Uint8Array {
  const ts = new TsWriter()
  ts.section(0, buildPat(7, 0x1f0))
  const announced = streams.map((_, i) => ({ type: 0x06, pid: 0x130 + i, componentTag: 0x30 + i }))
  ts.section(0x1f0, buildPmt(7, 0x111, announced))
  for (const [i, captions] of streams.entries()) for (const c of captions) ts.pes(0x130 + i, 0xbd, c.pts, c.payload)
  return ts.bytes()
}

async function extract(bytes: Uint8Array, probedStreams = 1): Promise<CaptionExtraction & { ass: string[] }> {
  const workDir = path.join(dir, `job-${seq++}`)
  await mkdir(workDir)
  const inputPath = path.join(workDir, 'source.ts')
  await Bun.write(inputPath, bytes)
  const input = { inputPath, workDir, startTimeSec: START, durationSec: DURATION, probedStreams }
  const res = await extractAribCaptions(input, never)
  return { ...res, ass: await Promise.all(res.tracks.map((t) => Bun.file(t.path).text())) }
}

/** `[start, end, text]` of every dialogue. */
const cues = (ass: string | undefined) =>
  [...(ass ?? '').matchAll(/^Dialogue: 0,([^,]+),([^,]+),(?:[^,]*,){6}(.*)$/gm)].map((m) => [
    m[1],
    m[2],
    m[3]?.replace(/\{[^}]*\}/g, '')
  ])

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kototv-caption-test-'))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

describe('extractAribCaptions (real ts2ass)', () => {
  test('one track per language with dialogue, none for a declared but silent language', async () => {
    const res = await extract(
      captionStream([
        at(0, managementPayload(['jpn', 'eng', 'por'])),
        at(1, statementPayload(0, 'こんにちは')),
        at(2, statementPayload(1, 'hello')),
        at(3, statementPayload(2, '')),
        at(4, statementPayload(0, '')),
        at(5, statementPayload(1, ''))
      ])
    )
    expect(res.complete).toBe(true)
    expect(res.tracks.map((t) => t.language)).toEqual(['jpn', 'eng'])
    expect(cues(res.ass[0])).toEqual([['0:00:01.00', '0:00:04.00', 'こんにちは']])
    expect(cues(res.ass[1])?.map((c) => c.slice(0, 2))).toEqual([['0:00:02.00', '0:00:05.00']])
  })

  test('the final caption survives without a clear: 10s, capped at the end of the file', async () => {
    const early = await extract(
      captionStream([
        at(0, managementPayload(['jpn'])),
        at(1, statementPayload(0, 'さいしょ')),
        at(5, statementPayload(0, 'さいご'))
      ])
    )
    expect(cues(early.ass[0])).toEqual([
      ['0:00:01.00', '0:00:05.00', 'さいしょ'],
      ['0:00:05.00', '0:00:15.00', 'さいご']
    ])
    const late = await extract(
      captionStream([at(0, managementPayload(['jpn'])), at(57.5, statementPayload(0, 'さいご'))])
    )
    expect(cues(late.ass[0])).toEqual([['0:00:57.50', '0:01:00.00', 'さいご']])
  })

  test('no announced captions: nothing to convert, nothing lost', async () => {
    expect(await extract(captionStream(), 0)).toEqual({ tracks: [], complete: true, ass: [] })
  })

  test('announced captions without any dialogue: no phantom track, but not verifiably complete', async () => {
    const silent = [at(0, managementPayload(['jpn', 'eng'])), at(1, statementPayload(0, ''))]
    for (const captions of [[], silent]) {
      expect(await extract(captionStream(captions))).toEqual({ tracks: [], complete: false, ass: [] })
    }
  })

  test('every caption PID is converted; one silent or unseen PID makes the result incomplete', async () => {
    const jpn = [at(0, managementPayload(['jpn'])), at(1, statementPayload(0, 'いち'))]
    const eng = [at(0, managementPayload(['eng'])), at(2, statementPayload(0, 'に'))]
    const both = await extract(captionStream(jpn, eng), 2)
    expect(both.complete).toBe(true)
    expect(both.tracks.map((t) => t.language)).toEqual(['jpn', 'eng'])
    expect(both.ass.map((a) => cues(a)[0]?.[2])).toEqual(['いち', 'に'])
    for (const partial of [await extract(captionStream(jpn, []), 2), await extract(captionStream(jpn), 2)]) {
      expect(partial.complete).toBe(false)
      expect(partial.tracks.map((t) => t.language)).toEqual(['jpn'])
    }
  })

  test('any loss keeps the good captions but marks the result incomplete', async () => {
    const head = at(0, managementPayload(['jpn']))
    const good = [at(1, statementPayload(0, 'あ')), at(2, statementPayload(0, 'い'))]
    const corrupt = statementPayload(0, 'う')
    corrupt[corrupt.length - 1] = (corrupt.at(-1) as number) ^ 0xff
    for (const bad of [brokenStatementPayload(0), corrupt, drcsStatementPayload(0), statementPayload(3, 'え')]) {
      const res = await extract(captionStream([head, ...good, at(3, bad)]))
      expect(res.complete).toBe(false)
      expect(
        cues(res.ass[0])
          .slice(0, 2)
          .map((c) => c[2])
      ).toEqual(['あ', 'い'])
    }
    expect(await extract(captionStream([head, at(1, brokenStatementPayload(0))]))).toMatchObject({
      tracks: [],
      complete: false
    })
  })

  test('garbage and truncated files never throw', async () => {
    const stream = captionStream([at(0, managementPayload(['jpn'])), at(1, statementPayload(0, 'あ'))])
    const garbage = new Uint8Array(200_000).map((_, i) => (i * 7919) & 0xff)
    expect(await extract(garbage, 0)).toMatchObject({ tracks: [], complete: false })
    expect((await extract(stream.subarray(0, 188 * 2 + 50))).tracks).toEqual([])
    const resynced = await extract(Buffer.concat([garbage.subarray(0, 1001), stream]))
    expect(cues(resynced.ass[0])).toHaveLength(1)
  })

  test('a missing start time or unreadable source is reported as incomplete', async () => {
    const inputPath = path.join(dir, 'nostart.ts')
    await Bun.write(inputPath, captionStream([at(0, managementPayload(['jpn'])), at(1, statementPayload(0, 'あ'))]))
    const input = { workDir: dir, startTimeSec: null, durationSec: DURATION, probedStreams: 1 }
    expect(await extractAribCaptions({ ...input, inputPath }, never)).toEqual({ tracks: [], complete: false })
    const missing = { ...input, inputPath: `${inputPath}.nope` }
    expect(await extractAribCaptions(missing, never)).toEqual({ tracks: [], complete: false })
  })

  test('abort rejects', async () => {
    const inputPath = path.join(dir, 'abort.ts')
    await Bun.write(inputPath, captionStream([]))
    const input = { inputPath, workDir: dir, startTimeSec: START, durationSec: DURATION, probedStreams: 0 }
    await expect(extractAribCaptions(input, AbortSignal.abort())).rejects.toThrow()
    expect((await readdir(dir)).filter((f) => f.endsWith('.ass'))).toEqual([])
  })
})

describe('scanCaptionPes', () => {
  test('reassembles multi-packet PES, skips duplicates and drops a PES with a lost packet', async () => {
    const payload = new Uint8Array(500).map((_, i) => i & 0xff)
    const bytes = captionStream([at(0, payload), at(1, payload)])
    const packets = Array.from({ length: bytes.length / 188 }, (_, i) => bytes.subarray(i * 188, (i + 1) * 188))
    const scan = async (list: Uint8Array[]) => {
      const file = path.join(dir, `scan-${seq++}.ts`)
      await Bun.write(file, Buffer.concat(list))
      return scanCaptionPes(file, never)
    }
    const pts = (res: Awaited<ReturnType<typeof scan>>) => res.streams[0]?.captions.map((c) => c.pts)
    const whole = await scan(packets)
    expect(whole).toMatchObject({ lost: 0, hasProgram: true })
    expect(pts(whole)).toEqual([START * 90_000, (START + 1) * 90_000])
    expect(Buffer.from(payload).equals(whole.streams[0]?.captions[0]?.payload as Uint8Array)).toBe(true)
    const doubled = await scan(packets.flatMap((p) => [p, p]))
    expect([pts(doubled)?.length, doubled.lost]).toEqual([2, 0])
    const dropped = await scan(packets.filter((_, i) => i !== 3))
    expect(pts(dropped)).toEqual([(START + 1) * 90_000])
    expect(dropped.lost).toBeGreaterThan(0)
    const cut = await scan(packets.slice(0, -1))
    expect([pts(cut)?.length, cut.lost]).toEqual([1, 1])
  })
})

describe('planCaptionTracks', () => {
  const management = managementPayload(['jpn'])

  test('handles the 33-bit PTS wrap and clamps captions shown just before the start', () => {
    const start = 2 ** 33 / 90_000 - 1
    const plan = planCaptionTracks(
      [
        { pts: 2 ** 33 - 180_000, payload: management },
        { pts: 2 ** 33 - 180_000, payload: statementPayload(0, 'あ') },
        { pts: 90_000, payload: statementPayload(0, 'い') }
      ],
      start,
      DURATION
    )
    expect(plan.tracks[0]?.statements.map((s) => Math.round(s.timeSec))).toEqual([0, 2])
  })

  test('counts captions outside the file and keeps the sentinel after the last statement', async () => {
    const captions = [at(0, management), at(1, statementPayload(0, 'あ')), at(500, statementPayload(0, 'い'))]
    const plan = planCaptionTracks(captions, START, DURATION)
    expect(plan.losses).toBe(1)
    const file = path.join(dir, 'sentinel.ts')
    await Bun.write(file, buildCaptionTs(plan.tracks[0] as (typeof plan.tracks)[0], DURATION))
    expect((await scanCaptionPes(file, never)).streams[0]?.captions.map((c) => c.pts / 90_000)).toEqual([1, 1, 11])
  })
})

describe('normalizeAss', () => {
  const doc = (...events: string[]) => `PlayResX: 1920\nPlayResY: 1080\n${events.join('\n\n')}\n`
  const line = (start: string, end: string, text: string) => `Dialogue: 0,${start},${end},Normal,,0,0,0,,{\\an7}${text}`

  test('drops empty and invalid ranges and clamps to the duration', () => {
    const out = normalizeAss(
      doc(
        line('0:00:01.00', '0:00:01.00', 'zero'),
        line('0:00:01.00', 'NaN:NaN:NaN.NaN', 'nan'),
        line('0:00:09.00', '0:00:30.00', 'a,b'),
        line('0:00:11.00', '0:00:12.00', 'late')
      ),
      10
    )
    expect(cues(out?.ass)).toEqual([['0:00:09.00', '0:00:10.00', 'a,b']])
    expect(out).toMatchObject({ lastStartSec: 9, dropped: 3 })
  })
  test('null without visible text or without a canvas', () => {
    expect(normalizeAss(doc(line('0:00:01.00', '0:00:02.00', '\u3000')), 10)).toBeNull()
    expect(normalizeAss(`PlayResX: -1\nPlayResY: -1\n${line('0:00:01.00', '0:00:02.00', 'x')}`, 10)).toBeNull()
  })
})

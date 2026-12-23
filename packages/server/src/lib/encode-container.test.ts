import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { managementPayload, spliceCaptions, statementPayload } from '@server/lib/arib-caption.fixture'
import { type EncodeContainer, planEmbeddedSubtitles } from '@server/lib/encode-container'
import {
  buildEncodeJobArgs,
  ENCODE_PROBE_ARGS,
  ENCODE_TEMP_OUTPUT_RE,
  type EncodeProfileLike,
  encodeTempOutputPath,
  fallbackFinalOutputPath,
  type ProbeSummary,
  preferredFinalOutputPath,
  spawnEncodeProcess,
  summarizeProbe,
  thumbnailPathFor,
  validateEncodedOutput
} from '@server/lib/ffmpeg-encode'
import { runFfprobeJson } from '@server/lib/ffprobe'
import { prepareEncodeSubtitles } from '@server/services/encode-subtitles'

const JOB = 'abcdef12-0000-4000-8000-000000000000'
const PROFILE: EncodeProfileLike = {
  mode: 'advanced',
  codec: 'avc',
  quality: 'low',
  hwAccel: 'cpu',
  rateControl: 'vbr',
  bitrateKbps: 500,
  qpValue: 28,
  keepOriginalResolution: true,
  resolution: 'hd720'
}
const never = new AbortController().signal
const savedContainer = process.env.ENCODE_CONTAINER

afterEach(() => {
  if (savedContainer === undefined) delete process.env.ENCODE_CONTAINER
  else process.env.ENCODE_CONTAINER = savedContainer
})

describe('ENCODE_CONTAINER', () => {
  test('mkv opts in; anything else stays mp4', () => {
    for (const [value, ext] of [
      ['mkv', 'mkv'],
      ['mp4', 'mp4'],
      ['', 'mp4'],
      ['webm', 'mp4']
    ] as const) {
      process.env.ENCODE_CONTAINER = value
      expect(encodeTempOutputPath('/rec/a.ts', JOB)).toBe(`/rec/a.encode.abcdef12.tmp.${ext}`)
      expect(ENCODE_TEMP_OUTPUT_RE.test(encodeTempOutputPath('/rec/a.ts', JOB))).toBe(true)
      expect(preferredFinalOutputPath('/rec/a.ts')).toBe(`/rec/a.${ext}`)
      expect(fallbackFinalOutputPath('/rec/a.ts', JOB)).toBe(`/rec/a.enc.abcdef12.${ext}`)
      const args = buildEncodeJobArgs({ inputPath: '/rec/a.ts', outputPath: '/rec/o', profile: PROFILE })
      expect(args[args.lastIndexOf('-f') + 1]).toBe(ext === 'mkv' ? 'matroska' : 'mp4')
    }
  })

  test('re-encodes across containers never overwrite the source', () => {
    expect(preferredFinalOutputPath('/rec/a.mkv', 'mkv')).toBeNull()
    expect(preferredFinalOutputPath('/rec/a.mkv', 'mp4')).toBe('/rec/a.mp4')
    expect(preferredFinalOutputPath('/rec/a.mp4', 'mkv')).toBe('/rec/a.mkv')
    expect(thumbnailPathFor('/rec/a.mkv')).toBe('/rec/a_thumb.jpg')
  })
})

describe('container args', () => {
  const build = (o: Partial<Parameters<typeof buildEncodeJobArgs>[0]>) =>
    buildEncodeJobArgs({ inputPath: '/i.ts', outputPath: '/o', profile: PROFILE, ...o }).join(' ')

  test('mkv keeps channel counts, normalising unknown and unsupported ones', () => {
    const a = build({ container: 'mkv', audioChannels: [2, 6, 0, 1, 24] })
    expect(a).toContain('-ac:a:0 2 -b:a:0 192k -ac:a:1 6 -b:a:1 384k -ac:a:2 2 -b:a:2 192k -ac:a:3 1')
    expect(a).toContain('-ac:a:4 6')
    expect(a).not.toContain('-ac 2')
    expect(a).not.toContain('faststart')
  })
  test('sidecars become extra inputs mapped after embedded subtitles', () => {
    const a = build({
      container: 'mkv',
      embedded: [{ index: 2, encoder: 'ass' }],
      sidecars: [{ path: '/t/caption-0.ass', language: 'jpn' }]
    })
    expect(a).toContain('-i /i.ts -f ass -i /t/caption-0.ass -map 0:v:0 -map 0:a? -map 0:s:2 -map 1:s:0')
    expect(a).toContain('-c:s:0 ass -c:s:1 copy -metadata:s:s:1 language=jpn')
  })
  test('planEmbeddedSubtitles reports subtitles that cannot be carried over', () => {
    expect(planEmbeddedSubtitles('mkv', ['ass', 'mov_text', 'hdmv_pgs_subtitle'])).toEqual({
      embedded: [
        { index: 0, encoder: 'copy' },
        { index: 1, encoder: 'ass' },
        { index: 2, encoder: 'copy' }
      ],
      complete: true
    })
    expect(planEmbeddedSubtitles('mkv', ['arib_caption', 'ass'])).toEqual({
      embedded: [{ index: 1, encoder: 'copy' }],
      complete: false
    })
    expect(planEmbeddedSubtitles('mp4', ['ass', 'dvd_subtitle'])).toEqual({
      embedded: [{ index: 0, encoder: 'mov_text' }],
      complete: false
    })
  })
  test('validation requires all audio (mkv) and every mapped subtitle', () => {
    const source: ProbeSummary = { durationSec: 60, videoStreams: 1, audioStreams: 2 }
    const v = (output: Partial<ProbeSummary>, requireAllAudio: boolean, expectedSubtitles = 0) =>
      validateEncodedOutput({
        source,
        output: { ...source, ...output },
        outputSizeBytes: 1,
        recordingDurationSec: 60,
        requireAllAudio,
        expectedSubtitles
      })
    expect(v({ audioStreams: 1 }, false)).toBeNull()
    expect(v({ audioStreams: 1 }, true)).toBe('output_audio_missing')
    expect(v({ subtitleCodecs: ['ass'] }, true, 2)).toBe('output_subtitles_missing')
    expect(v({ subtitleCodecs: ['ass', 'ass'] }, true, 2)).toBeNull()
  })
})

const hasFfmpeg = Bun.which('ffmpeg') !== null && Bun.which('ffprobe') !== null

describe.skipIf(!hasFfmpeg)('real FFmpeg encode', () => {
  let dir = ''
  let source = ''
  const probe = async (file: string) => summarizeProbe(await runFfprobeJson(file, ENCODE_PROBE_ARGS, 15_000))
  const ffmpeg = async (args: string[]) => {
    const res = await spawnEncodeProcess(['-hide_banner', '-loglevel', 'error', '-y', ...args], never, () => {})
    expect(res).toEqual({ exitCode: 0, stderrTail: '' })
  }

  async function encode(inputPath: string, container: EncodeContainer) {
    const src = await probe(inputPath)
    const subs = await prepareEncodeSubtitles({ container, inputPath, source: src }, never)
    const outputPath = path.join(dir, `${path.basename(inputPath)}.${container}`)
    const { embedded, sidecars, complete } = subs
    const audioChannels = src.audioChannels ?? []
    const args = { inputPath, outputPath, profile: PROFILE, container, audioChannels, embedded, sidecars }
    try {
      const res = await spawnEncodeProcess(buildEncodeJobArgs(args), never, () => {})
      expect(res).toEqual({ exitCode: 0, stderrTail: '' })
    } finally {
      await subs.cleanup()
    }
    for (const sidecar of sidecars) expect(await Bun.file(sidecar.path).exists()).toBe(false)
    return { outputPath, complete, out: await probe(outputPath) }
  }

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kototv-container-test-'))
    const av = path.join(dir, 'av.ts')
    await ffmpeg([
      ...['-f', 'lavfi', '-i', 'testsrc2=s=320x240:d=8:r=30000/1001', '-f', 'lavfi', '-i', 'sine=d=8'],
      ...['-f', 'lavfi', '-i', 'sine=d=8:f=880', '-map', '0', '-map', '1', '-map', '2'],
      ...['-c:v', 'mpeg2video', '-c:a', 'aac', '-ac:a:0', '6', '-ac:a:1', '2', '-f', 'mpegts', av]
    ])
    const start = (await probe(av)).startTimeSec as number
    const at = (sec: number, payload: Uint8Array) => ({ pts: Math.round((start + sec) * 90_000), payload })
    source = path.join(dir, 'rec.ts')
    const captions = [
      // Before the first audio / video frame: must not shift the caption timing.
      at(-0.5, managementPayload(['jpn', 'eng'])),
      at(1, statementPayload(0, 'にほんご')),
      at(2, statementPayload(1, 'english')),
      at(3, statementPayload(0, '')),
      at(6, statementPayload(0, 'さいご'))
    ]
    await Bun.write(source, spliceCaptions(await Bun.file(av).bytes(), 2, captions))
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  test('TS -> MKV keeps all audio and both caption languages in sync; MKV -> MKV / MP4 carry them on', async () => {
    const { outputPath, out, complete } = await encode(source, 'mkv')
    expect(complete).toBe(true)
    expect(out).toMatchObject({ audioChannels: [6, 2], subtitleCodecs: ['ass', 'ass'] })

    const json = await runFfprobeJson(
      outputPath,
      [
        '-select_streams',
        's',
        '-show_entries',
        'packet=stream_index,pts_time,duration_time:stream=index:stream_tags=language:stream_disposition=default'
      ],
      15_000
    )
    expect(json.streams?.map((s) => [s.tags?.language, s.disposition?.default])).toEqual([
      ['jpn', 0],
      ['eng', 0]
    ])
    const packets = json.packets as Array<{ stream_index: number; pts_time: string; duration_time: string }>
    const times = (stream: number) =>
      packets.filter((p) => p.stream_index === stream).map((p) => [Number(p.pts_time), Number(p.duration_time)])
    const jpn = times(3)
    expect(jpn).toHaveLength(2)
    expect(jpn[0]?.[0]).toBeCloseTo(1, 1)
    expect(jpn[0]?.[1]).toBeCloseTo(2, 1)
    expect(jpn[1]?.[0]).toBeCloseTo(6, 1)
    // Never cleared: shown until the end of the 8s programme.
    expect(Math.abs((jpn[1]?.[1] ?? 0) - 2)).toBeLessThan(0.15)
    expect(times(4)[0]?.[0]).toBeCloseTo(2, 1)

    const again = await encode(outputPath, 'mkv')
    expect(again.out).toMatchObject({ audioChannels: [6, 2], subtitleCodecs: ['ass', 'ass'] })
    const mp4 = await encode(outputPath, 'mp4')
    expect(mp4.out).toMatchObject({ audioChannels: [2, 2], subtitleCodecs: ['mov_text', 'mov_text'] })
    const back = await encode(mp4.outputPath, 'mkv')
    expect(back.out).toMatchObject({ subtitleCodecs: ['ass', 'ass'] })
  }, 60_000)

  test('TS -> MP4 (default) is unchanged: stereo audio, no subtitles', async () => {
    const { out, complete } = await encode(source, 'mp4')
    expect(complete).toBe(true)
    expect(out).toMatchObject({ audioChannels: [2, 2], subtitleCodecs: [] })
  }, 30_000)
})

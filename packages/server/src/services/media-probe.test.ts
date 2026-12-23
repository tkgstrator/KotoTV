import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { FfprobeError, type FfprobeJson, type FfprobeStream } from '@server/lib/ffprobe'
import {
  _mediaProbeStateForTests,
  _setMediaProbeDepsForTests,
  invalidateProbeCache,
  isAudioTrackIndexInvalid,
  isDualMonoStream,
  parseAudioTracks,
  probeRecordingAudioTracks,
  shouldEnableAacDualMono
} from '@server/services/media-probe'

const REC = '11111111-1111-4111-8111-111111111111'

const aac = (over: Partial<FfprobeStream> = {}): FfprobeStream => ({
  index: 1,
  codec_type: 'audio',
  codec_name: 'aac',
  channels: 2,
  channel_layout: 'stereo',
  tags: { language: 'jpn' },
  disposition: { default: 1, dub: 0 },
  ...over
})

let root: string
let file: string

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kototv-probe-'))
  file = path.join(root, 'rec.ts')
  await writeFile(file, 'x'.repeat(376))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

afterEach(() => {
  _setMediaProbeDepsForTests(null)
})

describe('ISDB-T dual-mono detection', () => {
  test('plain stereo jpn is NOT dual-mono', () => {
    expect(isDualMonoStream(aac())).toBe(false)
  })

  test('5.1 surround is NOT dual-mono', () => {
    expect(isDualMonoStream(aac({ channels: 6, channel_layout: '5.1', tags: { language: 'jpn' } }))).toBe(false)
  })

  test('FFmpeg ARIB tag "jpn,eng" on a 2ch track is dual-mono', () => {
    expect(isDualMonoStream(aac({ tags: { language: 'jpn,eng' } }))).toBe(true)
    expect(isDualMonoStream(aac({ tags: { language: 'jpn,jpn' } }))).toBe(true)
  })

  test('comma language on a non-2ch track is not enough', () => {
    expect(isDualMonoStream(aac({ channels: 1, channel_layout: 'mono', tags: { language: 'jpn,eng' } }))).toBe(false)
  })

  test('layout "dual", dub disposition or 二カ国語 title marks dual-mono', () => {
    expect(isDualMonoStream(aac({ channel_layout: 'dual mono' }))).toBe(true)
    expect(isDualMonoStream(aac({ disposition: { dub: 1 } }))).toBe(true)
    expect(isDualMonoStream(aac({ tags: { language: 'jpn', title: '二カ国語' } }))).toBe(true)
  })

  test('mirakc EPG componentType 0x02 is a dual-mono hint; other types are not', () => {
    expect(isDualMonoStream(aac(), { componentType: 0x02 })).toBe(true)
    expect(isDualMonoStream(aac(), { componentType: 0x03 })).toBe(false)
    expect(isDualMonoStream(aac(), null)).toBe(false)
  })
})

describe('parseAudioTracks', () => {
  test('maps audio-relative indices, absolute stream indices and nulls', () => {
    const json: FfprobeJson = {
      streams: [
        aac({ index: 1 }),
        { index: 2, codec_name: 'mp2', channels: 2, channel_layout: 'stereo', tags: { language: 'jpn,eng' } }
      ]
    }
    const tracks = parseAudioTracks(json, [{ componentType: 0x03 }, { componentType: 0x02 }])
    expect(tracks).toEqual([
      {
        index: 0,
        streamIndex: 1,
        codec: 'aac',
        language: 'jpn',
        title: null,
        channels: 2,
        channelLayout: 'stereo',
        isDualMono: false
      },
      {
        index: 1,
        streamIndex: 2,
        codec: 'mp2',
        language: 'jpn,eng',
        title: null,
        channels: 2,
        channelLayout: 'stereo',
        isDualMono: true
      }
    ])
  })

  test('empty / missing streams produce no tracks', () => {
    expect(parseAudioTracks({})).toEqual([])
    expect(parseAudioTracks({ streams: [] })).toEqual([])
  })
})

describe('validation helpers', () => {
  const tracks = parseAudioTracks({ streams: [aac(), aac({ index: 2, codec_name: 'mp2' })] })

  test('isAudioTrackIndexInvalid', () => {
    expect(isAudioTrackIndexInvalid(tracks, 0)).toBe(false)
    expect(isAudioTrackIndexInvalid(tracks, 1)).toBe(false)
    expect(isAudioTrackIndexInvalid(tracks, 2)).toBe(true)
    expect(isAudioTrackIndexInvalid([], 0)).toBe(false)
    expect(isAudioTrackIndexInvalid(null, 5)).toBe(false) // probe unavailable: best-effort
  })

  test('shouldEnableAacDualMono only for AAC or unknown', () => {
    expect(shouldEnableAacDualMono(tracks, 0)).toBe(true)
    expect(shouldEnableAacDualMono(tracks, 1)).toBe(false)
    expect(shouldEnableAacDualMono(null, 0)).toBe(true)
  })
})

describe('probeRecordingAudioTracks cache & concurrency', () => {
  test('completed files are cached by stat and re-probed after the file changes', async () => {
    let calls = 0
    _setMediaProbeDepsForTests({
      ffprobe: async () => {
        calls++
        return { streams: [aac()] }
      }
    })
    expect(await probeRecordingAudioTracks(REC, file, false)).toHaveLength(1)
    expect(await probeRecordingAudioTracks(REC, file, false)).toHaveLength(1)
    expect(calls).toBe(1)
    await appendFile(file, 'y'.repeat(188))
    await probeRecordingAudioTracks(REC, file, false)
    expect(calls).toBe(2)
    invalidateProbeCache(REC)
    await probeRecordingAudioTracks(REC, file, false)
    expect(calls).toBe(3)
  })

  test('concurrent identical probes are single-flight', async () => {
    let calls = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    _setMediaProbeDepsForTests({
      ffprobe: async () => {
        calls++
        await gate
        return { streams: [aac(), aac({ index: 2 })] }
      }
    })
    const all = Promise.all([1, 2, 3].map(() => probeRecordingAudioTracks(REC, file, true)))
    await Bun.sleep(5)
    expect(_mediaProbeStateForTests().inFlight).toBe(1)
    release()
    const results = await all
    expect(calls).toBe(1)
    for (const r of results) expect(r).toHaveLength(2)
  })

  test('at most 4 probes run at once', async () => {
    let running = 0
    let peak = 0
    _setMediaProbeDepsForTests({
      ffprobe: async () => {
        running++
        peak = Math.max(peak, running)
        await Bun.sleep(10)
        running--
        return { streams: [] }
      }
    })
    const ids = Array.from({ length: 9 }, (_, i) => `${REC.slice(0, -2)}${String(i).padStart(2, '0')}`)
    await Promise.all(ids.map((id) => probeRecordingAudioTracks(id, file, true)))
    expect(peak).toBe(4)
    expect(_mediaProbeStateForTests().activeProbes).toBe(0)
  })

  test('ffprobe failure returns null and is not cached', async () => {
    let calls = 0
    _setMediaProbeDepsForTests({
      ffprobe: async () => {
        calls++
        throw new FfprobeError('timeout', 'ffprobe timeout')
      }
    })
    expect(await probeRecordingAudioTracks(REC, file, true)).toBeNull()
    expect(await probeRecordingAudioTracks(REC, file, true)).toBeNull()
    expect(calls).toBe(2)
  })

  test('EPG hint is fetched best-effort and an unreachable mirakc never fails the probe', async () => {
    _setMediaProbeDepsForTests({
      ffprobe: async () => ({ streams: [aac()] }),
      fetchEpgAudios: async () => [{ componentType: 0x02 }]
    })
    const withHint = await probeRecordingAudioTracks(REC, file, true, { programId: '123' })
    expect(withHint?.[0]?.isDualMono).toBe(true)

    _setMediaProbeDepsForTests({
      ffprobe: async () => ({ streams: [aac()] }),
      fetchEpgAudios: async () => {
        throw new Error('ECONNREFUSED')
      }
    })
    const without = await probeRecordingAudioTracks(REC, file, true, { programId: '123' })
    expect(without?.[0]?.isDualMono).toBe(false)
  })

  test('missing completed file returns null without probing', async () => {
    let calls = 0
    _setMediaProbeDepsForTests({
      ffprobe: async () => {
        calls++
        return { streams: [] }
      }
    })
    expect(await probeRecordingAudioTracks(REC, path.join(root, 'missing.ts'), false)).toBeNull()
    expect(calls).toBe(0)
  })
})

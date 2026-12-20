import { describe, expect, test } from 'bun:test'
import {
  buildFfmpegArgs,
  buildLlHlsFmp4Args,
  buildMpegtsArgs,
  buildRecordingHlsArgs,
  type DirectStreamArgsOptions
} from '@server/lib/ffmpeg'
import {
  AUDIO_RESAMPLE_FILTER,
  audioVariantSuffix,
  buildAudioFilter,
  buildAudioFlags,
  buildAudioInputFlags,
  buildAudioMapping,
  isDefaultAudioSelection
} from '@server/lib/ffmpeg-audio'

const BASE: DirectStreamArgsOptions = { hwAccel: 'none', codec: 'avc', quality: 'mid' }
const URL = 'http://mirakc:40772/api/services/1/stream'

function valueAfter(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

function indexOfInput(args: string[]): number {
  return args.indexOf('-i')
}

describe('ffmpeg-audio primitives', () => {
  test('buildAudioInputFlags emits -dual_mono_mode only for main/sub with AAC enabled', () => {
    expect(buildAudioInputFlags({ dualMonoMode: 'main', enableAacDualMono: true })).toEqual(['-dual_mono_mode', 'main'])
    expect(buildAudioInputFlags({ dualMonoMode: 'sub', enableAacDualMono: true })).toEqual(['-dual_mono_mode', 'sub'])
    expect(buildAudioInputFlags({ dualMonoMode: 'both', enableAacDualMono: true })).toEqual([])
    expect(buildAudioInputFlags({ dualMonoMode: 'main', enableAacDualMono: false })).toEqual([])
    expect(buildAudioInputFlags({})).toEqual([])
  })

  test('buildAudioMapping maps first video + selected optional audio track', () => {
    expect(buildAudioMapping()).toEqual(['-map', '0:v:0', '-map', '0:a:0?'])
    expect(buildAudioMapping(2)).toEqual(['-map', '0:v:0', '-map', '0:a:2?'])
  })

  test('buildAudioFilter prefixes pan with aformat=channel_layouts=stereo', () => {
    expect(buildAudioFilter('main', false)).toBe('aformat=channel_layouts=stereo,pan=stereo|c0=c0|c1=c0')
    expect(buildAudioFilter('sub', false)).toBe('aformat=channel_layouts=stereo,pan=stereo|c0=c1|c1=c1')
    expect(buildAudioFilter('both', false)).toBeNull()
    expect(buildAudioFilter('both', true)).toBe(AUDIO_RESAMPLE_FILTER)
    expect(buildAudioFilter('sub', true)).toBe(
      `aformat=channel_layouts=stereo,pan=stereo|c0=c1|c1=c1,${AUDIO_RESAMPLE_FILTER}`
    )
  })

  test('buildAudioFlags keeps the Phase 1 default output', () => {
    expect(buildAudioFlags({ includeResample: true })).toEqual([
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-b:a',
      '128k',
      '-af',
      AUDIO_RESAMPLE_FILTER
    ])
    expect(buildAudioFlags({ includeResample: false })).toEqual(['-c:a', 'aac', '-ac', '2', '-b:a', '128k'])
  })

  test('variant suffix is empty for the default selection only', () => {
    expect(isDefaultAudioSelection(undefined)).toBe(true)
    expect(audioVariantSuffix({ audioTrackIndex: 0, dualMonoMode: 'both' })).toBe('')
    expect(audioVariantSuffix({ audioTrackIndex: 1, dualMonoMode: 'both' })).toBe('_a1_both')
    expect(audioVariantSuffix({ audioTrackIndex: 0, dualMonoMode: 'sub' })).toBe('_a0_sub')
  })
})

describe('live builders', () => {
  test('default audio options reproduce Phase 1 args exactly', () => {
    const defaults = buildFfmpegArgs({ ...BASE, outputDir: '/hls/x', inputUrl: URL })
    const explicit = buildFfmpegArgs({
      ...BASE,
      outputDir: '/hls/x',
      inputUrl: URL,
      audioTrackIndex: 0,
      dualMonoMode: 'both',
      enableAacDualMono: true
    })
    expect(explicit).toEqual(defaults)
    expect(defaults).not.toContain('-dual_mono_mode')
    expect(valueAfter(defaults, '-af')).toBe(AUDIO_RESAMPLE_FILTER)
  })

  test('HLS: -dual_mono_mode precedes -i and the track map + pan chain are applied', () => {
    const args = buildFfmpegArgs({
      ...BASE,
      outputDir: '/hls/x',
      inputUrl: URL,
      audioTrackIndex: 1,
      dualMonoMode: 'sub',
      enableAacDualMono: true
    })
    const dm = args.indexOf('-dual_mono_mode')
    expect(dm).toBeGreaterThan(-1)
    expect(dm).toBeLessThan(indexOfInput(args))
    expect(args[indexOfInput(args) + 1]).toBe(URL)
    expect(args).toContain('0:a:1?')
    expect(valueAfter(args, '-af')).toBe(
      `aformat=channel_layouts=stereo,pan=stereo|c0=c1|c1=c1,${AUDIO_RESAMPLE_FILTER}`
    )
  })

  test('mock pipe:0 input also carries pre-input dual-mono flags', () => {
    const args = buildFfmpegArgs({ ...BASE, outputDir: '/hls/x', dualMonoMode: 'main', enableAacDualMono: true })
    expect(args.indexOf('-dual_mono_mode')).toBeLessThan(indexOfInput(args))
    expect(args[indexOfInput(args) + 1]).toBe('pipe:0')
  })

  test.each([
    ['ll-hls', buildLlHlsFmp4Args],
    ['mpegts', buildMpegtsArgs]
  ])('%s forwards audio selection', (_name, build) => {
    const args = build({ ...BASE, inputUrl: URL, audioTrackIndex: 2, dualMonoMode: 'main', enableAacDualMono: true })
    expect(args.indexOf('-dual_mono_mode')).toBeLessThan(indexOfInput(args))
    expect(args).toContain('0:a:2?')
    expect(valueAfter(args, '-af')).toContain('pan=stereo|c0=c0|c1=c0')
    expect(valueAfter(args, '-af')).toContain(AUDIO_RESAMPLE_FILTER)
    const plain = build({ ...BASE, inputUrl: URL })
    expect(plain).not.toContain('-dual_mono_mode')
    expect(plain).toContain('0:a:0?')
  })

  test('non-AAC selection falls back to the pan filter only', () => {
    const args = buildMpegtsArgs({ ...BASE, inputUrl: URL, dualMonoMode: 'sub', enableAacDualMono: false })
    expect(args).not.toContain('-dual_mono_mode')
    expect(valueAfter(args, '-af')).toStartWith('aformat=channel_layouts=stereo,pan=')
  })
})

describe('VOD / chase builder', () => {
  const VOD = {
    inputPath: '/rec/a.ts',
    outputDir: '/rec/.hls-cache/a',
    codec: 'avc',
    quality: 'mid',
    hwAccel: 'none'
  } as const

  test('default VOD args: file input, no resample, no dual-mono', () => {
    const args = buildRecordingHlsArgs(VOD)
    expect(args[indexOfInput(args) + 1]).toBe('/rec/a.ts')
    expect(args).not.toContain('-dual_mono_mode')
    expect(args).not.toContain('-af')
    expect(args).toContain('0:a:0?')
  })

  test('VOD dual-mono sub with AAC', () => {
    const args = buildRecordingHlsArgs({ ...VOD, audioTrackIndex: 1, dualMonoMode: 'sub', enableAacDualMono: true })
    expect(args.indexOf('-dual_mono_mode')).toBeLessThan(indexOfInput(args))
    expect(args).toContain('0:a:1?')
    expect(valueAfter(args, '-af')).toBe('aformat=channel_layouts=stereo,pan=stereo|c0=c1|c1=c1')
  })

  test('chase reads mpegts from pipe:0 and resamples audio', () => {
    const args = buildRecordingHlsArgs({ ...VOD, chase: true, dualMonoMode: 'main', enableAacDualMono: true })
    const i = indexOfInput(args)
    expect(args[i + 1]).toBe('pipe:0')
    expect(args.slice(0, i)).toContain('mpegts')
    expect(args.indexOf('-dual_mono_mode')).toBeLessThan(i)
    expect(args).not.toContain('/rec/a.ts')
    expect(valueAfter(args, '-af')).toBe(
      `aformat=channel_layouts=stereo,pan=stereo|c0=c0|c1=c0,${AUDIO_RESAMPLE_FILTER}`
    )
    expect(valueAfter(args, '-hls_playlist_type')).toBe('event')
  })
})

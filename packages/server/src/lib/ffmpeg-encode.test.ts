import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  buildEncodeJobArgs,
  ENCODE_TEMP_OUTPUT_RE,
  type EncodeProfileLike,
  encodeTempOutputPath,
  fallbackFinalOutputPath,
  type ProbeSummary,
  parseProgressOutTimeSec,
  planOriginalRetention,
  preferredFinalOutputPath,
  progressPercent,
  summarizeProbe,
  thumbnailPathFor,
  validateEncodedOutput
} from '@server/lib/ffmpeg-encode'
import {
  _resetQsvDeviceCacheForTests,
  _resetVaapiDeviceCacheForTests,
  resolveQsvDevice
} from '@server/lib/ffmpeg-video'

const PROFILE: EncodeProfileLike = {
  mode: 'advanced',
  codec: 'avc',
  quality: 'medium',
  hwAccel: 'cpu',
  rateControl: 'vbr',
  bitrateKbps: 4000,
  qpValue: 23,
  keepOriginalResolution: true,
  resolution: 'hd720'
}

const IN = '/rec/show.ts'
const OUT = '/rec/show.encode.12345678.tmp.mp4'
const args = (p: Partial<EncodeProfileLike> = {}) =>
  buildEncodeJobArgs({ inputPath: IN, outputPath: OUT, profile: { ...PROFILE, ...p } })
const after = (a: string[], flag: string) => a[a.indexOf(flag) + 1]

describe('buildEncodeJobArgs', () => {
  beforeEach(() => _resetVaapiDeviceCacheForTests())

  test('input, stream mapping, audio, faststart MP4 container and progress to stdout', () => {
    const a = args()
    expect(a.indexOf('-fflags')).toBeLessThan(a.indexOf('-i'))
    expect(after(a, '-fflags')).toBe('+discardcorrupt')
    expect(after(a, '-i')).toBe(IN)
    expect(a.join(' ')).toContain('-map 0:v:0 -map 0:a?')
    expect(a.join(' ')).toContain('-c:a aac -ac 2 -b:a 192k')
    expect(after(a, '-movflags')).toBe('+faststart')
    expect(after(a, '-f')).toBe('mp4')
    expect(after(a, '-progress')).toBe('pipe:1')
    expect(a).toContain('-nostats')
    expect(a.at(-1)).toBe(OUT)
    expect(a).toContain('-y')
  })

  test('AVC on CPU uses libx264 with deinterlace and advanced bitrate', () => {
    const a = args()
    expect(after(a, '-c:v')).toBe('libx264')
    expect(after(a, '-vf')).toContain('yadif')
    expect(after(a, '-b:v')).toBe('4000k')
    expect(a).not.toContain('-hwaccel')
  })

  test('HEVC on CPU uses libx265 tagged hvc1', () => {
    const a = args({ codec: 'hevc' })
    expect(after(a, '-c:v')).toBe('libx265')
    expect(after(a, '-tag:v')).toBe('hvc1')
  })

  test('NVENC uses cuda pre-input before -i and nvenc encoders', () => {
    const avc = args({ hwAccel: 'nvenc' })
    expect(avc.indexOf('-hwaccel')).toBeLessThan(avc.indexOf('-i'))
    expect(after(avc, '-hwaccel')).toBe('cuda')
    expect(after(avc, '-c:v')).toBe('h264_nvenc')
    expect(after(args({ hwAccel: 'nvenc', codec: 'hevc' }), '-c:v')).toBe('hevc_nvenc')
  })

  test('VAAPI uses a device pre-input and the vaapi encoder with scale_vaapi', () => {
    const a = args({ hwAccel: 'vaapi', keepOriginalResolution: false, resolution: 'hd720' })
    expect(a.indexOf('-vaapi_device')).toBeLessThan(a.indexOf('-i'))
    expect(after(a, '-c:v')).toBe('h264_vaapi')
    expect(after(a, '-vf')).toContain('scale_vaapi=w=1280:h=720')
  })

  test('simple mode resolves rate control from the quality preset', () => {
    const a = args({ mode: 'simple', quality: 'low', bitrateKbps: 9999, rateControl: 'cbr' })
    expect(after(a, '-b:v')).toBe('1500k')
    expect(a).not.toContain('-minrate:v')
    expect(after(args({ mode: 'simple', quality: 'high' }), '-b:v')).toBe('6000k')
  })

  test('advanced CQP uses -qp on CPU / -cq on NVENC', () => {
    expect(after(args({ rateControl: 'cqp', qpValue: 30 }), '-qp')).toBe('30')
    expect(after(args({ rateControl: 'cqp', qpValue: 30, hwAccel: 'nvenc' }), '-cq')).toBe('30')
  })

  test('resolution scaling only when keepOriginalResolution is false', () => {
    expect(after(args(), '-vf')).not.toContain('scale=')
    expect(after(args({ keepOriginalResolution: false, resolution: 'sd480' }), '-vf')).toContain('scale=854:480')
  })

  test('VP9 is software libvpx-vp9 with row-mt / good deadline and never hw pre-input', () => {
    const a = args({ codec: 'vp9', hwAccel: 'nvenc' })
    expect(after(a, '-c:v')).toBe('libvpx-vp9')
    expect(after(a, '-row-mt')).toBe('1')
    expect(after(a, '-deadline')).toBe('good')
    expect(after(a, '-cpu-used')).toBe('4')
    expect(a).not.toContain('-hwaccel')
    expect(after(args({ codec: 'vp9', rateControl: 'cqp', qpValue: 31 }), '-crf')).toBe('31')
  })

  test('never forces a constant output frame rate (no -r)', () => {
    expect(args()).not.toContain('-r')
  })

  test('NVENC keep: software yadif only (frames stay in system memory, no CUDA scaler)', () => {
    const a = args({ hwAccel: 'nvenc', keepOriginalResolution: true })
    expect(after(a, '-hwaccel')).toBe('cuda')
    expect(a).not.toContain('-hwaccel_output_format')
    expect(after(a, '-vf')).toBe('yadif=0:-1:0')
  })

  test('NVENC resize: uploads software-deinterlaced frames before scale_cuda', () => {
    const a = args({ hwAccel: 'nvenc', keepOriginalResolution: false, resolution: 'hd720' })
    expect(after(a, '-vf')).toBe('yadif=0:-1:0,hwupload_cuda,scale_cuda=1280:720')
    const hevc = args({ hwAccel: 'nvenc', codec: 'hevc', keepOriginalResolution: false, resolution: 'sd480' })
    expect(after(hevc, '-vf')).toBe('yadif=0:-1:0,hwupload_cuda,scale_cuda=854:480')
    expect(after(hevc, '-c:v')).toBe('hevc_nvenc')
  })

  test('VAAPI keep: uploads without any forced 1080p scaling', () => {
    const a = args({ hwAccel: 'vaapi', keepOriginalResolution: true, resolution: 'hd720' })
    const vf = after(a, '-vf')
    expect(vf).toBe('yadif=0:-1:0,format=nv12,hwupload')
    expect(vf).not.toContain('scale')
    expect(a.join(' ')).not.toContain('1920')
    expect(a).not.toContain('-s')
  })

  test('VAAPI resize: single chain ending in scale_vaapi at the target', () => {
    const a = args({ hwAccel: 'vaapi', codec: 'hevc', keepOriginalResolution: false, resolution: 'hd1080' })
    expect(after(a, '-vf')).toBe('yadif=0:-1:0,format=nv12,hwupload,scale_vaapi=w=1920:h=1080')
    expect(a.filter((x) => x === '-vf').length).toBe(1)
    expect(after(a, '-c:v')).toBe('hevc_vaapi')
  })
})

describe('buildEncodeJobArgs: Intel QSV', () => {
  const UPLOAD = 'format=nv12,hwupload=extra_hw_frames=64'
  beforeEach(() => {
    _resetQsvDeviceCacheForTests()
    resolveQsvDevice({ existsSync: () => false, readdirSync: () => ['card0', 'renderD128'] })
  })
  afterEach(() => _resetQsvDeviceCacheForTests())

  test('AVC/HEVC: QSV device init before -i, software decode, medium preset, keep resolution', () => {
    const a = args({ hwAccel: 'qsv' })
    expect(after(a, '-init_hw_device')).toBe('qsv=hw,child_device=/dev/dri/renderD128')
    expect(after(a, '-filter_hw_device')).toBe('hw')
    expect(a.indexOf('-init_hw_device')).toBeLessThan(a.indexOf('-i'))
    expect(a).not.toContain('-hwaccel')
    expect(after(a, '-vf')).toBe(`yadif=0:-1:0,${UPLOAD}`)
    expect(after(a, '-c:v')).toBe('h264_qsv')
    expect(after(a, '-preset')).toBe('medium')
    expect(a).not.toContain('-s')
    const hevc = args({ hwAccel: 'qsv', codec: 'hevc' })
    expect(after(hevc, '-c:v')).toBe('hevc_qsv')
    expect(after(hevc, '-tag:v')).toBe('hvc1')
  })

  test('resize scales in software before hwupload', () => {
    const a = args({ hwAccel: 'qsv', keepOriginalResolution: false, resolution: 'hd720' })
    expect(after(a, '-vf')).toBe(`yadif=0:-1:0,scale=1280:720:flags=bicubic,${UPLOAD}`)
  })

  test('VP9 uses native vp9_qsv with low-power VDENC (no -bf / -tag:v)', () => {
    const a = args({ hwAccel: 'qsv', codec: 'vp9' })
    expect(after(a, '-c:v')).toBe('vp9_qsv')
    expect(after(a, '-low_power')).toBe('1')
    expect(after(a, '-preset')).toBe('medium')
    expect(after(a, '-vf')).toBe(`yadif=0:-1:0,${UPLOAD}`)
    expect(a.indexOf('-init_hw_device')).toBeLessThan(a.indexOf('-i'))
    expect(a).not.toContain('libvpx-vp9')
    expect(a).not.toContain('-tag:v')
    const resized = args({ hwAccel: 'qsv', codec: 'vp9', keepOriginalResolution: false, resolution: 'sd480' })
    expect(after(resized, '-vf')).toBe(`yadif=0:-1:0,scale=854:480:flags=bicubic,${UPLOAD}`)
  })

  test('CQP maps to -global_quality, clamping 0 to 1 (0 disables ICQ)', () => {
    expect(after(args({ hwAccel: 'qsv', rateControl: 'cqp', qpValue: 22 }), '-global_quality')).toBe('22')
    expect(after(args({ hwAccel: 'qsv', rateControl: 'cqp', qpValue: 0 }), '-global_quality')).toBe('1')
  })
})

describe('buildEncodeJobArgs: AMD AMF', () => {
  test('AVC/HEVC: no device init, nv12 system-memory input, balanced quality, keep resolution', () => {
    const a = args({ hwAccel: 'amf' })
    expect(a).not.toContain('-hwaccel')
    expect(a).not.toContain('-init_hw_device')
    expect(after(a, '-vf')).toBe('yadif=0:-1:0')
    expect(after(a, '-pix_fmt')).toBe('nv12')
    expect(after(a, '-c:v')).toBe('h264_amf')
    expect(after(a, '-quality')).toBe('balanced')
    expect(a).not.toContain('-s')
    const hevc = args({ hwAccel: 'amf', codec: 'hevc' })
    expect(after(hevc, '-c:v')).toBe('hevc_amf')
    expect(after(hevc, '-tag:v')).toBe('hvc1')
  })

  test('resize scales in software', () => {
    const a = args({ hwAccel: 'amf', keepOriginalResolution: false, resolution: 'hd720' })
    expect(after(a, '-vf')).toBe('yadif=0:-1:0,scale=1280:720:flags=bicubic')
  })

  test('CQP: -qp_b only on h264_amf (hevc_amf has no qp_b option)', () => {
    const avc = args({ hwAccel: 'amf', rateControl: 'cqp', qpValue: 24 })
    expect(after(avc, '-rc')).toBe('cqp')
    expect(after(avc, '-qp_i')).toBe('24')
    expect(after(avc, '-qp_p')).toBe('24')
    expect(after(avc, '-qp_b')).toBe('24')
    const hevc = args({ hwAccel: 'amf', codec: 'hevc', rateControl: 'cqp', qpValue: 24 })
    expect(after(hevc, '-qp_i')).toBe('24')
    expect(hevc).not.toContain('-qp_b')
  })

  test('CBR (no -minrate:v) and peak-constrained VBR', () => {
    const cbr = args({ hwAccel: 'amf', rateControl: 'cbr', bitrateKbps: 5000 })
    expect(after(cbr, '-rc')).toBe('cbr')
    expect(after(cbr, '-maxrate:v')).toBe('5000k')
    expect(cbr).not.toContain('-minrate:v')
    const vbr = args({ hwAccel: 'amf', rateControl: 'vbr', bitrateKbps: 4000 })
    expect(after(vbr, '-rc')).toBe('vbr_peak')
    expect(after(vbr, '-maxrate:v')).toBe('6000k')
  })

  test('VP9 is rejected (vp9_amf does not exist)', () => {
    expect(() => args({ hwAccel: 'amf', codec: 'vp9' })).toThrow('unsupported_encoder')
  })
})

describe('output naming', () => {
  const JOB = 'abcdef12-0000-4000-8000-000000000000'
  test('temp / preferred / fallback paths', () => {
    expect(encodeTempOutputPath('/rec/a b.ts', JOB)).toBe('/rec/a b.encode.abcdef12.tmp.mp4')
    expect(ENCODE_TEMP_OUTPUT_RE.test('/rec/a b.encode.abcdef12.tmp.mp4')).toBe(true)
    expect(preferredFinalOutputPath('/rec/x.ts')).toBe('/rec/x.mp4')
    expect(preferredFinalOutputPath('/rec/x.MP4')).toBeNull()
    expect(fallbackFinalOutputPath('/rec/x.mp4', JOB)).toBe('/rec/x.enc.abcdef12.mp4')
    expect(thumbnailPathFor('/rec/x.enc.abcdef12.mp4')).toBe('/rec/x.enc.abcdef12_thumb.jpg')
    expect(thumbnailPathFor('/rec/x.jpg')).toBeNull()
  })
})

describe('dual-probe validation', () => {
  const src: ProbeSummary = { durationSec: 1800, videoStreams: 1, audioStreams: 2 }
  const ok: ProbeSummary = { durationSec: 1795, videoStreams: 1, audioStreams: 2 }
  const v = (o: Partial<ProbeSummary>, s: Partial<ProbeSummary> = {}, size = 100, recDur: number | null = 1800) =>
    validateEncodedOutput({
      source: { ...src, ...s },
      output: { ...ok, ...o },
      outputSizeBytes: size,
      recordingDurationSec: recDur
    })

  test('accepts a complete output', () => expect(v({})).toBeNull())
  test('rejects empty, video-less, audio-less and invalid-duration output', () => {
    expect(v({}, {}, 0)).toBe('output_empty')
    expect(v({ videoStreams: 0 })).toBe('output_no_video')
    expect(v({ audioStreams: 0 })).toBe('output_audio_missing')
    expect(v({ durationSec: null })).toBe('output_duration_invalid')
  })
  test('audio is only required when the source had audio', () => {
    expect(v({ audioStreams: 0 }, { audioStreams: 0 })).toBeNull()
  })
  test('>= 95% of probed source duration', () => {
    expect(v({ durationSec: 1710 })).toBeNull()
    expect(v({ durationSec: 1709 })).toBe('output_duration_short')
  })
  test('falls back to >= 80% of recording.durationSec when source duration is unknown', () => {
    expect(v({ durationSec: 1440 }, { durationSec: null })).toBeNull()
    expect(v({ durationSec: 1439 }, { durationSec: null })).toBe('output_duration_short')
    expect(v({ durationSec: 5 }, { durationSec: null }, 100, null)).toBeNull()
  })
  test('summarizeProbe counts streams and parses duration', () => {
    expect(
      summarizeProbe({
        format: { duration: '12.5', start_time: '0.500000' },
        streams: [
          { codec_type: 'video', start_time: '1.600000' },
          { codec_type: 'audio', channels: 6, start_time: '1.500000' },
          { codec_type: 'audio' },
          { codec_type: 'data' },
          { codec_type: 'subtitle', codec_name: 'arib_caption', start_time: '0.500000' }
        ]
      })
    ).toEqual({
      durationSec: 12.5,
      videoStreams: 1,
      audioStreams: 2,
      startTimeSec: 1.5,
      mappedDurationSec: 11.5,
      audioChannels: [6, 0],
      subtitleCodecs: ['arib_caption']
    })
    expect(summarizeProbe({ format: { duration: 'N/A' } })).toEqual({
      durationSec: null,
      videoStreams: 0,
      audioStreams: 0,
      startTimeSec: null,
      mappedDurationSec: null,
      audioChannels: [],
      subtitleCodecs: []
    })
  })
})

describe('planOriginalRetention', () => {
  test('deleteOriginal drops source and any preserved original', () => {
    expect(
      planOriginalRetention({
        deleteOriginal: true,
        sourcePath: '/r/a.mp4',
        prevOriginalPath: '/r/a.ts',
        finalPath: '/r/a.enc.1.mp4'
      })
    ).toEqual({ nextOriginalFilePath: null, pendingDeletes: ['/r/a.mp4', '/r/a.ts'] })
    expect(
      planOriginalRetention({
        deleteOriginal: true,
        sourcePath: '/r/a.ts',
        prevOriginalPath: null,
        finalPath: '/r/a.mp4'
      })
    ).toEqual({ nextOriginalFilePath: null, pendingDeletes: ['/r/a.ts'] })
  })
  test('keep mode preserves the first original and queues intermediate re-encodes', () => {
    expect(
      planOriginalRetention({
        deleteOriginal: false,
        sourcePath: '/r/a.ts',
        prevOriginalPath: null,
        finalPath: '/r/a.mp4'
      })
    ).toEqual({ nextOriginalFilePath: '/r/a.ts', pendingDeletes: [] })
    expect(
      planOriginalRetention({
        deleteOriginal: false,
        sourcePath: '/r/a.mp4',
        prevOriginalPath: '/r/a.ts',
        finalPath: '/r/a.enc.1.mp4'
      })
    ).toEqual({ nextOriginalFilePath: '/r/a.ts', pendingDeletes: ['/r/a.mp4'] })
  })
})

describe('progress parsing', () => {
  test('parses out_time_us / out_time_ms / out_time', () => {
    expect(parseProgressOutTimeSec('out_time_us=1500000')).toBe(1.5)
    expect(parseProgressOutTimeSec('out_time_ms=2000000')).toBe(2)
    expect(parseProgressOutTimeSec('out_time=00:01:02.500000')).toBeCloseTo(62.5)
    expect(parseProgressOutTimeSec('out_time=N/A')).toBeNull()
    expect(parseProgressOutTimeSec('progress=continue')).toBeNull()
  })
  test('progressPercent clamps to [0, 99.9] and needs a positive total', () => {
    expect(progressPercent(50, 100)).toBe(50)
    expect(progressPercent(500, 100)).toBe(99.9)
    expect(progressPercent(5, null)).toBeNull()
    expect(progressPercent(5, 0)).toBeNull()
  })
})

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { env } from '@server/lib/config'
import {
  _resetQsvDeviceCacheForTests,
  buildBenchmarkHwPreInput,
  buildHwPreInput,
  buildRateControlFlags,
  buildVideoFlags,
  type DeviceFs,
  fromFfmpegHwAccel,
  resolveQsvDevice,
  toFfmpegHwAccel,
  type VideoFlagsParams
} from '@server/lib/ffmpeg-video'
import { parseAvailableHwEncoders } from '@server/routes/status'

const UPLOAD = 'format=nv12,hwupload=extra_hw_frames=64'

function fakeFs(nodes: string[] | null, existing: string[] = []): DeviceFs {
  return {
    existsSync: (p) => existing.includes(p),
    readdirSync: () => {
      if (nodes === null) throw new Error('ENOENT')
      return nodes
    }
  }
}

/** Build flags with live-path defaults; override per test. */
function flags(p: Partial<VideoFlagsParams>): string[] {
  return buildVideoFlags({
    hwAccel: 'qsv',
    codec: 'avc',
    videoBitrate: 4000,
    rateControl: 'vbr',
    qpValue: 23,
    keep: true,
    targetDims: { width: 1280, height: 720 },
    gop: 60,
    deinterlace: true,
    ...p
  })
}

const after = (a: string[], flag: string) => (a.includes(flag) ? a[a.indexOf(flag) + 1] : undefined)

describe('DB <-> FFmpeg hwAccel mapping', () => {
  test('cpu <-> none, every hardware backend is identity', () => {
    expect(toFfmpegHwAccel('cpu')).toBe('none')
    expect(fromFfmpegHwAccel('none')).toBe('cpu')
    for (const hw of ['nvenc', 'qsv', 'vaapi', 'amf'] as const) {
      expect(toFfmpegHwAccel(hw)).toBe(hw)
      expect(fromFfmpegHwAccel(hw)).toBe(hw)
    }
  })
})

describe('resolveQsvDevice', () => {
  const original = env.QSV_DEVICE
  beforeEach(() => _resetQsvDeviceCacheForTests())
  afterEach(() => {
    env.QSV_DEVICE = original
    _resetQsvDeviceCacheForTests()
  })

  test('prefers renderD128', () => {
    env.QSV_DEVICE = undefined
    expect(resolveQsvDevice(fakeFs(['renderD129', 'renderD128', 'card0']))).toBe('/dev/dri/renderD128')
  })

  test('falls back to the first sorted renderD* node', () => {
    env.QSV_DEVICE = undefined
    expect(resolveQsvDevice(fakeFs(['renderD130', 'renderD129', 'card1']))).toBe('/dev/dri/renderD129')
  })

  test('returns null when /dev/dri is missing and QSV_DEVICE is unset', () => {
    env.QSV_DEVICE = undefined
    expect(resolveQsvDevice(fakeFs(null))).toBeNull()
  })

  test('QSV_DEVICE wins when it exists on disk', () => {
    env.QSV_DEVICE = '/dev/dri/renderD129'
    expect(resolveQsvDevice(fakeFs(['renderD128', 'renderD129'], ['/dev/dri/renderD129']))).toBe('/dev/dri/renderD129')
  })

  test('a configured but missing QSV_DEVICE is kept when no node is found', () => {
    env.QSV_DEVICE = '/dev/dri/renderD140'
    expect(resolveQsvDevice(fakeFs(null))).toBe('/dev/dri/renderD140')
  })

  test('caches per process until reset', () => {
    env.QSV_DEVICE = undefined
    expect(resolveQsvDevice(fakeFs(['renderD128']))).toBe('/dev/dri/renderD128')
    expect(resolveQsvDevice(fakeFs(null))).toBe('/dev/dri/renderD128')
    _resetQsvDeviceCacheForTests()
    expect(resolveQsvDevice(fakeFs(null))).toBeNull()
  })
})

describe('hardware pre-input', () => {
  beforeEach(() => _resetQsvDeviceCacheForTests())
  afterEach(() => _resetQsvDeviceCacheForTests())

  test('qsv with a DRM node uses child_device key-value syntax (live + benchmark)', () => {
    resolveQsvDevice(fakeFs(['renderD128']))
    const expected = ['-init_hw_device', 'qsv=hw,child_device=/dev/dri/renderD128', '-filter_hw_device', 'hw']
    expect(buildHwPreInput('qsv')).toEqual(expected)
    expect(buildBenchmarkHwPreInput('qsv')).toEqual(expected)
  })

  test('qsv without a DRM node lets FFmpeg pick its default device', () => {
    const saved = env.QSV_DEVICE
    env.QSV_DEVICE = undefined
    resolveQsvDevice(fakeFs(null))
    env.QSV_DEVICE = saved
    expect(buildHwPreInput('qsv')).toEqual(['-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw'])
  })

  test('amf needs no pre-input', () => {
    expect(buildHwPreInput('amf')).toEqual([])
    expect(buildBenchmarkHwPreInput('amf')).toEqual([])
  })
})

describe('buildVideoFlags: qsv', () => {
  test('avc live: software scale then upload, medium preset', () => {
    const a = flags({})
    expect(after(a, '-vf')).toBe(`yadif=0:-1:0,scale=1280:720:flags=bicubic,${UPLOAD}`)
    expect(after(a, '-c:v')).toBe('h264_qsv')
    expect(after(a, '-preset')).toBe('medium')
    expect(a).not.toContain('-bf')
  })

  test('hevc tags hvc1; zeroBFrames switches to veryfast + -bf 0', () => {
    const a = flags({ codec: 'hevc', zeroBFrames: true })
    expect(after(a, '-c:v')).toBe('hevc_qsv')
    expect(after(a, '-tag:v')).toBe('hvc1')
    expect(after(a, '-preset')).toBe('veryfast')
    expect(after(a, '-bf')).toBe('0')
  })

  test('vp9 uses vp9_qsv + -low_power 1 without -bf / -tag:v', () => {
    const a = flags({ codec: 'vp9', zeroBFrames: true, targetDims: null })
    expect(after(a, '-c:v')).toBe('vp9_qsv')
    expect(after(a, '-low_power')).toBe('1')
    expect(a).not.toContain('-bf')
    expect(a).not.toContain('-tag:v')
    expect(after(a, '-vf')).toBe(`yadif=0:-1:0,${UPLOAD}`)
  })

  test('keep-res and benchmark chains', () => {
    expect(after(flags({ targetDims: null }), '-vf')).toBe(`yadif=0:-1:0,${UPLOAD}`)
    expect(after(flags({ targetDims: null, deinterlace: false }), '-vf')).toBe(UPLOAD)
  })

  test('rate control: vbr / cbr shapes and clamped ICQ', () => {
    expect(buildRateControlFlags('qsv', 'vbr', 4000, 23)).toEqual([
      '-b:v',
      '4000k',
      '-maxrate:v',
      '6000k',
      '-bufsize',
      '8000k'
    ])
    expect(buildRateControlFlags('qsv', 'cbr', 4000, 23)).toContain('-minrate:v')
    expect(buildRateControlFlags('qsv', 'cqp', 4000, 22)).toEqual(['-global_quality', '22'])
    expect(buildRateControlFlags('qsv', 'cqp', 4000, 0)).toEqual(['-global_quality', '1'])
  })
})

describe('buildVideoFlags: amf', () => {
  test('avc: h264_amf, nv12, balanced; zeroBFrames → speed + -bf 0', () => {
    const a = flags({ hwAccel: 'amf' })
    expect(after(a, '-c:v')).toBe('h264_amf')
    expect(after(a, '-pix_fmt')).toBe('nv12')
    expect(after(a, '-quality')).toBe('balanced')
    expect(after(a, '-vf')).toBe('yadif=0:-1:0')
    const low = flags({ hwAccel: 'amf', zeroBFrames: true })
    expect(after(low, '-quality')).toBe('speed')
    expect(after(low, '-bf')).toBe('0')
  })

  test('hevc: hevc_amf + hvc1 and never -bf (VCN HEVC has no B-frames)', () => {
    const a = flags({ hwAccel: 'amf', codec: 'hevc', zeroBFrames: true })
    expect(after(a, '-c:v')).toBe('hevc_amf')
    expect(after(a, '-tag:v')).toBe('hvc1')
    expect(a).not.toContain('-bf')
  })

  test('resize scales in software; benchmark emits no -vf', () => {
    expect(after(flags({ hwAccel: 'amf', keep: false }), '-vf')).toBe('yadif=0:-1:0,scale=1280:720:flags=bicubic')
    expect(flags({ hwAccel: 'amf', targetDims: null, deinterlace: false })).not.toContain('-vf')
  })

  test('rate control: cbr / vbr_peak / cqp per codec', () => {
    expect(buildRateControlFlags('amf', 'cbr', 4000, 23)).toEqual([
      '-rc',
      'cbr',
      '-b:v',
      '4000k',
      '-maxrate:v',
      '4000k',
      '-bufsize',
      '8000k'
    ])
    expect(buildRateControlFlags('amf', 'vbr', 4000, 23)).toEqual([
      '-rc',
      'vbr_peak',
      '-b:v',
      '4000k',
      '-maxrate:v',
      '6000k',
      '-bufsize',
      '8000k'
    ])
    expect(buildRateControlFlags('amf', 'cqp', 4000, 25, 'avc')).toEqual([
      '-rc',
      'cqp',
      '-qp_i',
      '25',
      '-qp_p',
      '25',
      '-qp_b',
      '25'
    ])
    expect(buildRateControlFlags('amf', 'cqp', 4000, 25, 'hevc')).toEqual(['-rc', 'cqp', '-qp_i', '25', '-qp_p', '25'])
  })
})

describe('parseAvailableHwEncoders', () => {
  test('extracts known hardware video encoders only', () => {
    const stdout = [
      'Encoders:',
      ' V..... = Video',
      ' ------',
      ' V....D libx264              libx264 H.264 / AVC',
      ' V....D h264_amf             AMD AMF H.264 Encoder (codec h264)',
      ' V....D h264_qsv             H.264 / AVC (Intel Quick Sync Video acceleration) (codec h264)',
      ' V....D hevc_amf             AMD AMF HEVC encoder (codec hevc)',
      ' V....D hevc_qsv             HEVC (Intel Quick Sync Video acceleration) (codec hevc)',
      ' V....D vp9_qsv              VP9 video (Intel Quick Sync Video acceleration) (codec vp9)',
      ' A....D aac                  AAC (Advanced Audio Coding)'
    ].join('\n')
    expect(parseAvailableHwEncoders(stdout).sort()).toEqual(['h264_amf', 'h264_qsv', 'hevc_amf', 'hevc_qsv', 'vp9_qsv'])
  })

  test('empty / garbage output yields no encoders', () => {
    expect(parseAvailableHwEncoders('')).toEqual([])
    expect(parseAvailableHwEncoders('ffmpeg: command not found')).toEqual([])
  })
})

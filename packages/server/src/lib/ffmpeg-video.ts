// FFmpeg video side (split from ffmpeg.ts): VAAPI/QSV render-node resolution, quality presets,
// hardware pre-input flags, encoder/filter flags and rate control. Pure apart from the cached
// render-node lookups; never inline encoder flags elsewhere.

import { existsSync, readdirSync } from 'node:fs'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'

const vaapiLogger = logger.child({ module: 'ffmpeg-vaapi' })
const qsvLogger = logger.child({ module: 'ffmpeg-qsv' })

// ---------------------------------------------------------------------------
// VAAPI render-node resolution — cached per-process
// ---------------------------------------------------------------------------

export type DeviceFs = {
  existsSync: (p: string) => boolean
  readdirSync: (p: string) => string[]
}

const defaultFs: DeviceFs = { existsSync, readdirSync: (p: string) => readdirSync(p) as string[] }

/** Sorted `/dev/dri/renderD*` entries; empty when /dev/dri is missing or unreadable. */
function listRenderNodes(fs: DeviceFs): string[] {
  try {
    return fs
      .readdirSync('/dev/dri')
      .filter((e) => /^renderD\d+$/.test(e))
      .sort()
  } catch {
    return []
  }
}

/** renderD128 when present, else the first renderD* node, else null. */
function pickRenderNode(renderNodes: string[]): string | null {
  if (renderNodes.includes('renderD128')) return '/dev/dri/renderD128'
  return renderNodes.length > 0 ? `/dev/dri/${renderNodes[0]}` : null
}

let cachedVaapiDevice: string | undefined

export function resolveVaapiDevice(fsOverride?: DeviceFs): string {
  if (cachedVaapiDevice !== undefined) return cachedVaapiDevice

  const fs = fsOverride ?? defaultFs

  const configured = env.VAAPI_DEVICE

  // Priority 1: env-configured path exists on disk
  if (fs.existsSync(configured)) {
    cachedVaapiDevice = configured
    vaapiLogger.info({ device: cachedVaapiDevice }, 'VAAPI render node resolved (env-configured)')
    return cachedVaapiDevice
  }

  // Scan /dev/dri for renderD* nodes (missing / unreadable -> fallback below)
  const renderNodes = listRenderNodes(fs)

  // Priority 2: historical default renderD128 if present
  if (renderNodes.includes('renderD128')) {
    cachedVaapiDevice = '/dev/dri/renderD128'
    vaapiLogger.info({ device: cachedVaapiDevice }, 'VAAPI render node resolved (renderD128 found on disk)')
    return cachedVaapiDevice
  }

  // Priority 3: first available renderD* node
  if (renderNodes.length > 0) {
    cachedVaapiDevice = `/dev/dri/${renderNodes[0]}`
    vaapiLogger.info({ device: cachedVaapiDevice }, 'VAAPI render node resolved (first available node)')
    return cachedVaapiDevice
  }

  // Priority 4: fall back to configured value so FFmpeg surfaces a clear error
  cachedVaapiDevice = configured
  vaapiLogger.info(
    { device: cachedVaapiDevice },
    'VAAPI render node not found on disk — using configured value; FFmpeg will surface the error'
  )
  return cachedVaapiDevice
}

/** Reset the per-process VAAPI device cache. For tests only. */
export function _resetVaapiDeviceCacheForTests(): void {
  cachedVaapiDevice = undefined
}

// ---------------------------------------------------------------------------
// QSV render-node resolution — cached per-process (`null` = let FFmpeg pick, e.g. Windows)
// ---------------------------------------------------------------------------

let cachedQsvDevice: string | null | undefined

export function resolveQsvDevice(fsOverride?: DeviceFs): string | null {
  if (cachedQsvDevice !== undefined) return cachedQsvDevice
  const fs = fsOverride ?? defaultFs
  const configured = env.QSV_DEVICE
  if (configured && fs.existsSync(configured)) {
    cachedQsvDevice = configured
  } else {
    // An explicitly configured but missing path is kept so FFmpeg surfaces a concrete error.
    cachedQsvDevice = pickRenderNode(listRenderNodes(fs)) ?? configured ?? null
  }
  qsvLogger.info({ device: cachedQsvDevice }, 'QSV render node resolved')
  return cachedQsvDevice
}

/** Reset the per-process QSV device cache. For tests only. */
export function _resetQsvDeviceCacheForTests(): void {
  cachedQsvDevice = undefined
}

/** FFmpeg-side backend (`none` = software). */
export type HwAccel = 'none' | 'nvenc' | 'qsv' | 'vaapi' | 'amf'
/** DB-side backend (`HwAccelType` enum; `cpu` = software). */
export type DbHwAccel = 'cpu' | 'nvenc' | 'qsv' | 'vaapi' | 'amf'
export type Codec = 'avc' | 'hevc'
export type VideoCodec = Codec | 'vp9'

/** DB `cpu` maps to FFmpeg's software path (`none`); every other backend is identical. */
export function toFfmpegHwAccel(hwAccel: DbHwAccel): HwAccel {
  return hwAccel === 'cpu' ? 'none' : hwAccel
}

/** Inverse of `toFfmpegHwAccel` (FFmpeg `none` persists as DB `cpu`). */
export function fromFfmpegHwAccel(hwAccel: HwAccel): DbHwAccel {
  return hwAccel === 'none' ? 'cpu' : hwAccel
}
export type Quality = 'low' | 'mid' | 'high'
export type RateControl = 'cbr' | 'vbr' | 'cqp'

export type Resolution = 'hd1080' | 'hd720' | 'sd480'
export const RESOLUTION_DIMENSIONS: Record<Resolution, { width: number; height: number }> = {
  hd1080: { width: 1920, height: 1080 },
  hd720: { width: 1280, height: 720 },
  sd480: { width: 854, height: 480 }
}

export type QualityPreset = {
  width: number
  height: number
  bitrate: number
  fps: number
}

export const QUALITY_PRESETS: Record<Quality, QualityPreset> = {
  low: { width: 854, height: 480, bitrate: 1500, fps: 30 },
  mid: { width: 1280, height: 720, bitrate: 3000, fps: 30 },
  high: { width: 1920, height: 1080, bitrate: 6000, fps: 30 }
} as const

/** Return a resolution string like "1280x720" for a given quality. */
export function resolutionFor(quality: Quality): string {
  const { width, height } = QUALITY_PRESETS[quality]
  return `${width}x${height}`
}

/** `-r` / GOP / keyframe flags shared by every transcode builder (optionally preceded by `-s`). */
export function buildGopFlags(fps: number, gop: number, sizeFlag: readonly string[] = []): string[] {
  return [...sizeFlag, '-r', String(fps), '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0']
}

// ---------------------------------------------------------------------------
// Hardware pre-input & encoder flags
// ---------------------------------------------------------------------------

/**
 * QSV device init before `-i`. `child_device=<node>` key-value syntax is required: the positional
 * `qsv=hw:<x>` form is parsed as an MFX implementation name, not a DRM path.
 */
function buildQsvPreInput(): string[] {
  const device = resolveQsvDevice()
  const spec = device ? `qsv=hw,child_device=${device}` : 'qsv=hw'
  return ['-init_hw_device', spec, '-filter_hw_device', 'hw']
}

export function buildHwPreInput(hwAccel: HwAccel): string[] {
  switch (hwAccel) {
    case 'nvenc':
      return ['-hwaccel', 'cuda']
    case 'qsv':
      // Software decode (robust against corrupted broadcast TS) + hwupload in the -vf chain.
      return buildQsvPreInput()
    case 'vaapi':
      return ['-vaapi_device', resolveVaapiDevice()]
    default:
      // none / amf: AMF consumes system-memory nv12 frames and initializes its device internally.
      return []
  }
}

export function buildBenchmarkHwPreInput(hwAccel: HwAccel): string[] {
  switch (hwAccel) {
    case 'vaapi':
      return ['-vaapi_device', resolveVaapiDevice()]
    case 'qsv':
      return buildQsvPreInput()
    default:
      // Synthetic lavfi source generates software frames; nvenc, amf and cpu need no device flag.
      return []
  }
}

export type VideoFlagsParams = {
  hwAccel: HwAccel
  /** `vp9` is only routed here for QSV (`vp9_qsv`); other backends encode VP9 via libvpx-vp9. */
  codec: VideoCodec
  videoBitrate: number
  rateControl: RateControl
  qpValue: number
  keep: boolean
  /**
   * Scale target. `null` = never scale (true original resolution, VAAPI/QSV included). Live/VOD always
   * pass dims: their VAAPI/QSV path scales to the quality preset because `-s` cannot follow `hwupload`.
   */
  targetDims: { width: number; height: number } | null
  gop: number
  deinterlace: boolean
  zeroBFrames?: boolean
}

/** Encoder + filter + rate-control flags for every hwAccel backend (shared by live, VOD and file encode). */
export function buildVideoFlags(params: VideoFlagsParams): string[] {
  const {
    hwAccel,
    codec,
    videoBitrate,
    rateControl,
    qpValue,
    keep,
    targetDims,
    gop,
    deinterlace,
    zeroBFrames = false
  } = params
  const hevcTag = codec === 'hevc' ? ['-tag:v', 'hvc1'] : []
  const rcFlags = buildRateControlFlags(hwAccel, rateControl, videoBitrate, qpValue, codec)
  const bfFlags = zeroBFrames ? ['-bf', '0'] : []

  switch (hwAccel) {
    case 'nvenc': {
      const encoder = codec === 'hevc' ? 'hevc_nvenc' : 'h264_nvenc'
      // `-hwaccel cuda` without `-hwaccel_output_format cuda` hands frames back in system memory,
      // so software yadif is valid there; scale_cuda needs CUDA frames -> hwupload_cuda in between.
      const filters: string[] = []
      if (deinterlace) filters.push('yadif=0:-1:0')
      if (!keep && targetDims) filters.push('hwupload_cuda', `scale_cuda=${targetDims.width}:${targetDims.height}`)
      const vf = filters.length > 0 ? ['-vf', filters.join(',')] : []
      return [
        ...vf,
        '-c:v',
        encoder,
        '-preset',
        'p4',
        '-forced-idr',
        '1',
        '-no-scenecut',
        '1',
        ...bfFlags,
        ...hevcTag,
        ...rcFlags
      ]
    }
    case 'qsv': {
      const encoder = codec === 'hevc' ? 'hevc_qsv' : codec === 'vp9' ? 'vp9_qsv' : 'h264_qsv'
      // Software deinterlace/scale, then upload to QSV surfaces (never `-s` after hwupload).
      const chain: string[] = []
      if (deinterlace) chain.push('yadif=0:-1:0')
      if (targetDims) chain.push(`scale=${targetDims.width}:${targetDims.height}:flags=bicubic`)
      chain.push('format=nv12', 'hwupload=extra_hw_frames=64')
      // vp9_qsv requires low-power VDENC (Gen 9.5+ with HuC firmware).
      const codecFlags = codec === 'vp9' ? ['-low_power', '1'] : [...bfFlags, ...hevcTag]
      const preset = zeroBFrames ? 'veryfast' : 'medium'
      return ['-vf', chain.join(','), '-c:v', encoder, '-preset', preset, ...codecFlags, ...rcFlags]
    }
    case 'amf': {
      const encoder = codec === 'hevc' ? 'hevc_amf' : 'h264_amf'
      const filters: string[] = []
      if (deinterlace) filters.push('yadif=0:-1:0')
      if (!keep && targetDims) filters.push(`scale=${targetDims.width}:${targetDims.height}:flags=bicubic`)
      const vf = filters.length > 0 ? ['-vf', filters.join(',')] : []
      // AMD VCN HEVC has no B-frames: `-bf 0` only applies to h264_amf.
      const amfBf = codec === 'avc' && zeroBFrames ? ['-bf', '0'] : []
      const quality = zeroBFrames ? 'speed' : 'balanced'
      return [...vf, '-pix_fmt', 'nv12', '-c:v', encoder, '-quality', quality, ...amfBf, ...hevcTag, ...rcFlags]
    }
    case 'vaapi': {
      const encoder = codec === 'hevc' ? 'hevc_vaapi' : 'h264_vaapi'
      // Single -vf chain: optional software deinterlace -> nv12 -> hwupload -> optional scale_vaapi.
      const chain: string[] = []
      if (deinterlace) chain.push('yadif=0:-1:0')
      chain.push('format=nv12', 'hwupload')
      if (targetDims) chain.push(`scale_vaapi=w=${targetDims.width}:h=${targetDims.height}`)
      return ['-vf', chain.join(','), '-c:v', encoder, ...bfFlags, ...hevcTag, ...rcFlags]
    }
    default: {
      const filters: string[] = []
      if (deinterlace) filters.push('yadif=0:-1:0')
      if (!keep && targetDims) filters.push(`scale=${targetDims.width}:${targetDims.height}:flags=bicubic`)
      const vf = filters.length > 0 ? ['-vf', filters.join(',')] : []
      if (codec === 'hevc') {
        const x265Params = zeroBFrames
          ? `keyint=${gop}:min-keyint=${gop}:scenecut=0:bframes=0`
          : `keyint=${gop}:min-keyint=${gop}:scenecut=0`
        return [
          ...vf,
          '-pix_fmt',
          'yuv420p',
          '-c:v',
          'libx265',
          '-preset',
          'veryfast',
          '-tune',
          'zerolatency',
          '-x265-params',
          x265Params,
          '-tag:v',
          'hvc1',
          ...rcFlags
        ]
      }
      return [
        ...vf,
        '-pix_fmt',
        'yuv420p',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-tune',
        'zerolatency',
        ...bfFlags,
        ...rcFlags
      ]
    }
  }
}

export function buildRateControlFlags(
  hwAccel: HwAccel,
  rateControl: RateControl,
  bitrateKbps: number,
  qpValue: number,
  codec: VideoCodec = 'avc'
): string[] {
  const N = bitrateKbps
  if (hwAccel === 'amf') return buildAmfRateControlFlags(rateControl, N, qpValue, codec)
  switch (rateControl) {
    case 'vbr':
      return ['-b:v', `${N}k`, '-maxrate:v', `${Math.round(N * 1.5)}k`, '-bufsize', `${N * 2}k`]
    case 'cbr':
      return ['-b:v', `${N}k`, '-minrate:v', `${N}k`, '-maxrate:v', `${N}k`, '-bufsize', `${N * 2}k`]
    case 'cqp':
      switch (hwAccel) {
        case 'nvenc':
          return ['-cq', String(qpValue)]
        case 'qsv':
          // global_quality 0 disables ICQ in qsvenc and silently falls back to VBR: clamp to >= 1.
          return ['-global_quality', String(Math.max(1, qpValue))]
        default:
          return ['-qp', String(qpValue)]
      }
  }
}

/** AMF: explicit `-rc` mode; peak-constrained VBR; hevc_amf has no `-qp_b` option. */
function buildAmfRateControlFlags(rateControl: RateControl, N: number, qpValue: number, codec: VideoCodec): string[] {
  switch (rateControl) {
    case 'vbr':
      return ['-rc', 'vbr_peak', '-b:v', `${N}k`, '-maxrate:v', `${Math.round(N * 1.5)}k`, '-bufsize', `${N * 2}k`]
    case 'cbr':
      return ['-rc', 'cbr', '-b:v', `${N}k`, '-maxrate:v', `${N}k`, '-bufsize', `${N * 2}k`]
    case 'cqp': {
      const qp = String(qpValue)
      const qpB = codec === 'hevc' ? [] : ['-qp_b', qp]
      return ['-rc', 'cqp', '-qp_i', qp, '-qp_p', qp, ...qpB]
    }
  }
}

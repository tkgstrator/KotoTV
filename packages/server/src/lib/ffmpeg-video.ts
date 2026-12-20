// FFmpeg video side (split from ffmpeg.ts): VAAPI render-node resolution, quality presets,
// hardware pre-input flags, encoder/filter flags and rate control. Pure apart from the cached
// VAAPI device lookup; never inline encoder flags elsewhere.

import { existsSync, readdirSync } from 'node:fs'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'

const vaapiLogger = logger.child({ module: 'ffmpeg-vaapi' })

// ---------------------------------------------------------------------------
// VAAPI render-node resolution — cached per-process
// ---------------------------------------------------------------------------

let cachedVaapiDevice: string | undefined

export function resolveVaapiDevice(fsOverride?: {
  existsSync: (p: string) => boolean
  readdirSync: (p: string) => string[]
}): string {
  if (cachedVaapiDevice !== undefined) return cachedVaapiDevice

  const fs = fsOverride ?? { existsSync, readdirSync: (p: string) => readdirSync(p) as string[] }

  const configured = env.VAAPI_DEVICE

  // Priority 1: env-configured path exists on disk
  if (fs.existsSync(configured)) {
    cachedVaapiDevice = configured
    vaapiLogger.info({ device: cachedVaapiDevice }, 'VAAPI render node resolved (env-configured)')
    return cachedVaapiDevice
  }

  // Scan /dev/dri for renderD* nodes
  let renderNodes: string[] = []
  try {
    renderNodes = fs.readdirSync('/dev/dri').filter((e) => /^renderD\d+$/.test(e))
    renderNodes.sort()
  } catch {
    // /dev/dri does not exist or is not readable — fall through to fallback
  }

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

export type HwAccel = 'none' | 'nvenc' | 'qsv' | 'vaapi'
export type Codec = 'avc' | 'hevc'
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

export function buildHwPreInput(hwAccel: HwAccel): string[] {
  switch (hwAccel) {
    case 'nvenc':
      return ['-hwaccel', 'cuda']
    case 'qsv':
      return ['-hwaccel', 'qsv']
    case 'vaapi':
      return ['-vaapi_device', resolveVaapiDevice()]
    default:
      return []
  }
}

export function buildBenchmarkHwPreInput(hwAccel: HwAccel): string[] {
  switch (hwAccel) {
    case 'vaapi':
      return ['-vaapi_device', resolveVaapiDevice()]
    case 'qsv':
      return ['-init_hw_device', 'qsv=hw', '-filter_hw_device', 'hw']
    default:
      // Synthetic lavfi source generates software frames; nvenc and cpu need no -hwaccel decoder flag.
      return []
  }
}

export type VideoFlagsParams = {
  hwAccel: HwAccel
  codec: Codec
  videoBitrate: number
  rateControl: RateControl
  qpValue: number
  keep: boolean
  /**
   * Scale target. `null` = never scale (true original resolution, VAAPI included). Live/VOD always
   * pass dims: their VAAPI path scales to the quality preset because `-s` cannot follow `hwupload`.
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
  const rcFlags = buildRateControlFlags(hwAccel, rateControl, videoBitrate, qpValue)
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
      const encoder = codec === 'hevc' ? 'hevc_qsv' : 'h264_qsv'
      const filters: string[] = []
      if (deinterlace) filters.push('yadif=0:-1:0')
      if (!keep && targetDims) filters.push(`scale_qsv=w=${targetDims.width}:h=${targetDims.height}`)
      const vf = filters.length > 0 ? ['-vf', filters.join(',')] : []
      return [...vf, '-c:v', encoder, '-preset', 'veryfast', ...bfFlags, ...hevcTag, ...rcFlags]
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
  qpValue: number
): string[] {
  const N = bitrateKbps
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
          return ['-global_quality', String(qpValue)]
        default:
          return ['-qp', String(qpValue)]
      }
  }
}

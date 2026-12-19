// FFmpeg command builder — pure function, no side effects.
// All encoder flag tuning lives here; never inline flags in transcoder.ts.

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

export type FfmpegArgsOptions = {
  hwAccel: HwAccel
  codec: Codec
  quality: Quality
  outputDir: string
  /** Optional mirakc HTTP stream URL; defaults to pipe:0 when omitted (mock/test mode). */
  inputUrl?: string
  /** X-Mirakurun-Priority header for direct HTTP input. Default: 0. */
  mirakurunPriority?: number
  /** Length of each HLS segment in seconds. Default: 2. */
  segmentSeconds?: number
  /** Maximum number of segments kept in the playlist. Default: 6. */
  listSize?: number
  /** Low-latency encoding mode (disable B-frames, flush packets immediately). */
  lowLatency?: boolean
  /** Video bitrate override in kbps. Defaults from quality preset. */
  videoBitrate?: number
  /** Audio bitrate in kbps (appended as `<n>k`). Default: 128. */
  audioBitrate?: number
  /** Recording-only scale control. */
  keepOriginalResolution?: boolean
  resolution?: Resolution
  rateControl?: RateControl
  qpValue?: number
}

/**
 * Build the FFmpeg argument array for a live HLS transcode session.
 *
 * When `inputUrl` is provided, FFmpeg reads directly from mirakc over HTTP
 * (no `-reconnect*` flags to avoid PTS discontinuities on live streams).
 * Otherwise input defaults to `pipe:0` for synthetic/mock streams.
 *
 * HEVC streams emit fMP4 HLS segments (`init.mp4` + `%06d.m4s`) with `-tag:v hvc1`
 * for full Apple AVPlayer / AirPlay 2 / hls.js compatibility.
 */
export function buildFfmpegArgs(opts: FfmpegArgsOptions): string[] {
  const {
    hwAccel,
    codec,
    quality,
    outputDir,
    inputUrl,
    mirakurunPriority = 0,
    segmentSeconds = 2,
    listSize = 6,
    lowLatency = false,
    audioBitrate = 128
  } = opts

  const preset = QUALITY_PRESETS[quality]
  const videoBitrate = opts.videoBitrate ?? preset.bitrate
  const keepOriginalResolution = opts.keepOriginalResolution !== false
  const rateControl = opts.rateControl ?? 'vbr'
  const qpValue = opts.qpValue ?? 23
  const gop = preset.fps * segmentSeconds

  const overwrite = ['-y']
  const hwPreInput = buildHwPreInput(hwAccel)

  const input = inputUrl
    ? [
        '-headers',
        `X-Mirakurun-Priority: ${mirakurunPriority}\r\n`,
        '-user_agent',
        'KotoTV',
        '-rw_timeout',
        '15000000',
        '-probesize',
        '1500000',
        '-analyzeduration',
        '1500000',
        '-fflags',
        '+discardcorrupt',
        '-i',
        inputUrl
      ]
    : ['-i', 'pipe:0']

  // Optional audio mapping (`?`) prevents FFmpeg crashes on channels without an audio PID.
  const mapping = ['-map', '0:v:0', '-map', '0:a:0?']

  // VAAPI must scale inside the single `-vf` chain (never `-s` after `hwupload`).
  const targetDims =
    !keepOriginalResolution && opts.resolution
      ? RESOLUTION_DIMENSIONS[opts.resolution]
      : { width: preset.width, height: preset.height }

  const sizeFlag = hwAccel !== 'vaapi' && keepOriginalResolution ? ['-s', `${preset.width}x${preset.height}`] : []

  const timingFlags = [
    ...sizeFlag,
    '-r',
    String(preset.fps),
    '-g',
    String(gop),
    '-keyint_min',
    String(gop),
    '-sc_threshold',
    '0'
  ]

  const videoFlags = buildVideoFlags({
    hwAccel,
    codec,
    videoBitrate,
    rateControl,
    qpValue,
    keep: keepOriginalResolution,
    targetDims,
    gop,
    deinterlace: true,
    zeroBFrames: lowLatency
  })

  // Downmix Japanese broadcast 5.1ch / dual-mono changes cleanly to stereo AAC,
  // and align initial audio PTS with video so fMP4 segments don't start with an audio gap.
  const audioFlags = ['-c:a', 'aac', '-ac', '2', '-b:a', `${audioBitrate}k`, '-af', 'aresample=async=1:first_pts=0']
  const lowLatencyMuxFlags = lowLatency ? ['-muxdelay', '0', '-flush_packets', '1'] : []

  const hlsSegmentFlags =
    codec === 'hevc'
      ? [
          '-hls_segment_type',
          'fmp4',
          '-hls_fmp4_init_filename',
          'init.mp4',
          '-hls_segment_filename',
          `${outputDir}/%06d.m4s`
        ]
      : ['-hls_segment_filename', `${outputDir}/%06d.ts`]

  const hlsFlags = [
    ...lowLatencyMuxFlags,
    '-f',
    'hls',
    '-hls_time',
    String(segmentSeconds),
    '-hls_list_size',
    String(listSize),
    '-hls_flags',
    'delete_segments+independent_segments+temp_file',
    ...hlsSegmentFlags,
    `${outputDir}/playlist.m3u8`
  ]

  return [...overwrite, ...hwPreInput, ...input, ...mapping, ...timingFlags, ...videoFlags, ...audioFlags, ...hlsFlags]
}

export type DirectStreamArgsOptions = {
  hwAccel: HwAccel
  codec: Codec
  quality: Quality
  inputUrl?: string
  mirakurunPriority?: number
  videoBitrate?: number
  audioBitrate?: number
}

/**
 * Build FFmpeg args for LL-HLS fragmented MP4 stdout output (consumed by LlHlsMuxer).
 * Emits ~0.33s moof+mdat parts with 2s keyframe intervals and zero B-frames.
 */
export function buildLlHlsFmp4Args(opts: DirectStreamArgsOptions): string[] {
  const { hwAccel, codec, quality, inputUrl, mirakurunPriority = 0, audioBitrate = 128 } = opts
  const preset = QUALITY_PRESETS[quality]
  const videoBitrate = opts.videoBitrate ?? preset.bitrate
  const gop = preset.fps * 2 // 2s full segment (6 parts × ~0.33s)

  const hwPreInput = buildHwPreInput(hwAccel)
  const input = inputUrl
    ? [
        '-headers',
        `X-Mirakurun-Priority: ${mirakurunPriority}\r\n`,
        '-user_agent',
        'KotoTV',
        '-rw_timeout',
        '15000000',
        '-probesize',
        '1500000',
        '-analyzeduration',
        '1500000',
        '-fflags',
        '+discardcorrupt',
        '-i',
        inputUrl
      ]
    : ['-i', 'pipe:0']

  const mapping = ['-map', '0:v:0', '-map', '0:a:0?']
  const sizeFlag = hwAccel !== 'vaapi' ? ['-s', `${preset.width}x${preset.height}`] : []
  const timingFlags = [
    ...sizeFlag,
    '-r',
    String(preset.fps),
    '-g',
    String(gop),
    '-keyint_min',
    String(gop),
    '-sc_threshold',
    '0'
  ]

  const videoFlags = buildVideoFlags({
    hwAccel,
    codec,
    videoBitrate,
    rateControl: 'vbr',
    qpValue: 23,
    keep: true,
    targetDims: { width: preset.width, height: preset.height },
    gop,
    deinterlace: true,
    zeroBFrames: true
  })

  const audioFlags = ['-c:a', 'aac', '-ac', '2', '-b:a', `${audioBitrate}k`, '-af', 'aresample=async=1:first_pts=0']
  const fmp4Flags = [
    '-muxdelay',
    '0',
    '-flush_packets',
    '1',
    '-f',
    'mp4',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-frag_duration',
    '333333',
    'pipe:1'
  ]

  return ['-y', ...hwPreInput, ...input, ...mapping, ...timingFlags, ...videoFlags, ...audioFlags, ...fmp4Flags]
}

/**
 * Build FFmpeg args for KonomiTV-style direct MPEG-TS streaming over HTTP (mpegts.js).
 * Uses 1s GOP, zero B-frames, and immediate packet flushing for sub-1.5s latency.
 */
export function buildMpegtsArgs(opts: DirectStreamArgsOptions): string[] {
  const { hwAccel, codec, quality, inputUrl, mirakurunPriority = 0, audioBitrate = 128 } = opts
  const preset = QUALITY_PRESETS[quality]
  const videoBitrate = opts.videoBitrate ?? preset.bitrate
  const gop = preset.fps // 1s keyframe interval for fast join & chasing

  const hwPreInput = buildHwPreInput(hwAccel)
  const input = inputUrl
    ? [
        '-headers',
        `X-Mirakurun-Priority: ${mirakurunPriority}\r\n`,
        '-user_agent',
        'KotoTV',
        '-rw_timeout',
        '15000000',
        '-probesize',
        '1500000',
        '-analyzeduration',
        '1500000',
        '-fflags',
        '+discardcorrupt',
        '-i',
        inputUrl
      ]
    : ['-i', 'pipe:0']

  const mapping = ['-map', '0:v:0', '-map', '0:a:0?']
  const sizeFlag = hwAccel !== 'vaapi' ? ['-s', `${preset.width}x${preset.height}`] : []
  const timingFlags = [
    ...sizeFlag,
    '-r',
    String(preset.fps),
    '-g',
    String(gop),
    '-keyint_min',
    String(gop),
    '-sc_threshold',
    '0'
  ]

  const videoFlags = buildVideoFlags({
    hwAccel,
    codec,
    videoBitrate,
    rateControl: 'vbr',
    qpValue: 23,
    keep: true,
    targetDims: { width: preset.width, height: preset.height },
    gop,
    deinterlace: true,
    zeroBFrames: true
  })

  const audioFlags = ['-c:a', 'aac', '-ac', '2', '-b:a', `${audioBitrate}k`, '-af', 'aresample=async=1:first_pts=0']
  const tsFlags = [
    '-muxdelay',
    '0',
    '-flush_packets',
    '1',
    '-f',
    'mpegts',
    '-mpegts_flags',
    '+resend_headers',
    'pipe:1'
  ]

  return ['-y', ...hwPreInput, ...input, ...mapping, ...timingFlags, ...videoFlags, ...audioFlags, ...tsFlags]
}

export type RecordingHlsArgsOptions = {
  /** Absolute path to the recorded TS/MP4 file used as input. */
  inputPath: string
  /** Absolute path to the persistent VOD HLS cache directory. */
  outputDir: string
  codec: Codec
  quality: Quality
  hwAccel: HwAccel
  videoBitrate?: number
  audioBitrate?: number
  /** Length of each HLS segment in seconds. Default: 4. */
  segmentSeconds?: number
}

/**
 * Build FFmpeg args for transcoding a recording file to persistent VOD HLS.
 * Uses `-hls_playlist_type event` so playback starts immediately while transcoding
 * and FFmpeg appends `#EXT-X-ENDLIST` upon completion.
 */
export function buildRecordingHlsArgs(opts: RecordingHlsArgsOptions): string[] {
  const { inputPath, outputDir, codec, quality, hwAccel, audioBitrate = 128, segmentSeconds = 4 } = opts

  const preset = QUALITY_PRESETS[quality]
  const videoBitrate = opts.videoBitrate ?? preset.bitrate
  const gop = preset.fps * segmentSeconds

  const overwrite = ['-y']
  const hwPreInput = buildHwPreInput(hwAccel)
  const input = ['-fflags', '+discardcorrupt', '-i', inputPath]
  const mapping = ['-map', '0:v:0', '-map', '0:a:0?']

  const sizeFlag = hwAccel !== 'vaapi' ? ['-s', `${preset.width}x${preset.height}`] : []
  const timingFlags = [
    ...sizeFlag,
    '-r',
    String(preset.fps),
    '-g',
    String(gop),
    '-keyint_min',
    String(gop),
    '-sc_threshold',
    '0'
  ]

  const videoFlags = buildVideoFlags({
    hwAccel,
    codec,
    videoBitrate,
    rateControl: 'vbr',
    qpValue: 23,
    keep: true,
    targetDims: { width: preset.width, height: preset.height },
    gop,
    deinterlace: true
  })

  const audioFlags = ['-c:a', 'aac', '-ac', '2', '-b:a', `${audioBitrate}k`]

  const hlsSegmentFlags =
    codec === 'hevc'
      ? [
          '-hls_segment_type',
          'fmp4',
          '-hls_fmp4_init_filename',
          'init.mp4',
          '-hls_segment_filename',
          `${outputDir}/%06d.m4s`
        ]
      : ['-hls_segment_filename', `${outputDir}/%06d.ts`]

  const hlsFlags = [
    '-f',
    'hls',
    '-hls_time',
    String(segmentSeconds),
    '-hls_list_size',
    '0',
    '-hls_playlist_type',
    'event',
    '-hls_flags',
    'independent_segments+temp_file',
    ...hlsSegmentFlags,
    `${outputDir}/playlist.m3u8`
  ]

  return [...overwrite, ...hwPreInput, ...input, ...mapping, ...timingFlags, ...videoFlags, ...audioFlags, ...hlsFlags]
}

export type BenchmarkArgsOptions = {
  hwAccel: HwAccel
  codec: Codec
  rateControl: RateControl
  bitrateKbps: number
  qpValue: number
  keepOriginalResolution: boolean
  resolution: Resolution
  /** Duration in seconds for the synthetic source. Default: 5. */
  durationSec?: number
}

/**
 * Build the FFmpeg argument array for an encode-profile benchmark run.
 * Places hardware device initialization BEFORE `-f lavfi -i testsrc2=...`
 * (never emits `-hwaccel` after `-i`).
 */
export function buildBenchmarkArgs(opts: BenchmarkArgsOptions): string[] {
  const { hwAccel, codec, rateControl, bitrateKbps, qpValue, durationSec = 5 } = opts

  const hwInit = buildBenchmarkHwPreInput(hwAccel)
  const input = ['-y', ...hwInit, '-f', 'lavfi', '-i', `testsrc2=duration=${durationSec}:size=1920x1080:rate=30`]

  const videoFlags = buildVideoFlags({
    hwAccel,
    codec,
    videoBitrate: bitrateKbps,
    rateControl,
    qpValue,
    keep: true,
    targetDims: RESOLUTION_DIMENSIONS.hd1080,
    gop: 60,
    deinterlace: false
  })

  return [...input, ...videoFlags, '-an', '-f', 'null', '-']
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function buildHwPreInput(hwAccel: HwAccel): string[] {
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

function buildBenchmarkHwPreInput(hwAccel: HwAccel): string[] {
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

function buildVideoFlags(params: {
  hwAccel: HwAccel
  codec: Codec
  videoBitrate: number
  rateControl: RateControl
  qpValue: number
  keep: boolean
  targetDims: { width: number; height: number }
  gop: number
  deinterlace: boolean
  zeroBFrames?: boolean
}): string[] {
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
      const filters: string[] = []
      if (deinterlace) filters.push('yadif=0:-1:0')
      if (!keep) filters.push(`scale_cuda=${targetDims.width}:${targetDims.height}`)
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
      if (!keep) filters.push(`scale_qsv=w=${targetDims.width}:h=${targetDims.height}`)
      const vf = filters.length > 0 ? ['-vf', filters.join(',')] : []
      return [...vf, '-c:v', encoder, '-preset', 'veryfast', ...bfFlags, ...hevcTag, ...rcFlags]
    }
    case 'vaapi': {
      const encoder = codec === 'hevc' ? 'hevc_vaapi' : 'h264_vaapi'
      // Single -vf chain: optional software deinterlace -> nv12 -> hwupload -> scale_vaapi.
      const chain: string[] = []
      if (deinterlace) chain.push('yadif=0:-1:0')
      chain.push('format=nv12', 'hwupload')
      chain.push(`scale_vaapi=w=${targetDims.width}:h=${targetDims.height}`)
      return ['-vf', chain.join(','), '-c:v', encoder, ...bfFlags, ...hevcTag, ...rcFlags]
    }
    default: {
      const filters: string[] = []
      if (deinterlace) filters.push('yadif=0:-1:0')
      if (!keep) filters.push(`scale=${targetDims.width}:${targetDims.height}:flags=bicubic`)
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

function buildRateControlFlags(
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

// ---------------------------------------------------------------------------
// Recording thumbnail extraction (single JPEG frame)
// ---------------------------------------------------------------------------

export const THUMBNAIL_WIDTH = 640

export interface ThumbnailArgsOptions {
  inputPath: string
  outputPath: string
  /** Input-side seek in seconds; 0 disables `-ss`. */
  seekSec: number
  width?: number
}

export function buildThumbnailArgs(opts: ThumbnailArgsOptions): string[] {
  const width = opts.width ?? THUMBNAIL_WIDTH
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-fflags',
    '+discardcorrupt',
    '-probesize',
    '5000000',
    '-analyzeduration',
    '5000000',
    ...(opts.seekSec > 0 ? ['-ss', String(opts.seekSec)] : []),
    '-i',
    opts.inputPath,
    '-map',
    '0:v:0',
    '-an',
    '-sn',
    '-dn',
    // Deinterlace broadcast TS, then scale to display aspect (honours anamorphic SAR such
    // as 1440x1080 @ 4:3). The height expression deliberately contains no commas so the
    // filtergraph parser never splits it.
    '-vf',
    `yadif=0:-1:0,scale=${width}:trunc(ow/dar/2)*2:flags=bicubic:out_range=pc,setsar=1`,
    '-frames:v',
    '1',
    '-f',
    'image2',
    '-update',
    '1',
    '-c:v',
    'mjpeg',
    '-strict',
    'unofficial',
    '-q:v',
    '3',
    opts.outputPath
  ]
}

// FFmpeg command builders — pure functions, no side effects.
// All encoder flag tuning lives in lib/ffmpeg-*.ts; never inline flags in transcoder.ts.
// Split (Phase 2): video flags -> ffmpeg-video.ts, audio -> ffmpeg-audio.ts, inputs/HLS/thumbnail ->
// ffmpeg-io.ts. Only the 4 stream builders + benchmark live here.

import { buildAudioFlags, buildAudioInputFlags, buildAudioMapping, type DualMonoMode } from '@server/lib/ffmpeg-audio'
import { buildChaseInput, buildFileInput, buildHlsSegmentFlags, buildLiveInput } from '@server/lib/ffmpeg-io'
import {
  buildBenchmarkHwPreInput,
  buildGopFlags,
  buildHwPreInput,
  buildVideoFlags,
  type Codec,
  type HwAccel,
  QUALITY_PRESETS,
  type Quality,
  type RateControl,
  RESOLUTION_DIMENSIONS,
  type Resolution
} from '@server/lib/ffmpeg-video'

// Back-compat re-exports for existing importers only. New code imports from the split modules directly.
export { buildThumbnailArgs, THUMBNAIL_WIDTH, type ThumbnailArgsOptions } from '@server/lib/ffmpeg-io'
export {
  _resetQsvDeviceCacheForTests,
  _resetVaapiDeviceCacheForTests,
  type Codec,
  type HwAccel,
  QUALITY_PRESETS,
  type Quality,
  type RateControl,
  type Resolution,
  resolutionFor,
  resolveQsvDevice,
  resolveVaapiDevice
} from '@server/lib/ffmpeg-video'

/** VAAPI/QSV upload to hardware surfaces inside `-vf`; `-s` after `hwupload` would break the graph. */
function usesHwUpload(hwAccel: HwAccel): boolean {
  return hwAccel === 'vaapi' || hwAccel === 'qsv'
}

/** Phase 2 audio selection shared by every stream builder. Defaults reproduce Phase 1 args exactly. */
export type AudioArgsOptions = {
  /** Audio-relative track index (`-map 0:a:N?`). Default: 0. */
  audioTrackIndex?: number
  /** Dual-mono channel selection. Default: 'both'. */
  dualMonoMode?: DualMonoMode
  /** Emit `-dual_mono_mode` before `-i` (input track is, or may be, AAC). Default: false. */
  enableAacDualMono?: boolean
}

function audioPreInput(opts: AudioArgsOptions): string[] {
  return buildAudioInputFlags({
    dualMonoMode: opts.dualMonoMode ?? 'both',
    enableAacDualMono: opts.enableAacDualMono ?? false
  })
}

export type FfmpegArgsOptions = AudioArgsOptions & {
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
  const gop = preset.fps * segmentSeconds

  // VAAPI/QSV must scale inside the single `-vf` chain (never `-s` after `hwupload`).
  const targetDims =
    !keepOriginalResolution && opts.resolution
      ? RESOLUTION_DIMENSIONS[opts.resolution]
      : { width: preset.width, height: preset.height }
  const sizeFlag = !usesHwUpload(hwAccel) && keepOriginalResolution ? ['-s', `${preset.width}x${preset.height}`] : []

  const videoFlags = buildVideoFlags({
    hwAccel,
    codec,
    videoBitrate,
    rateControl: opts.rateControl ?? 'vbr',
    qpValue: opts.qpValue ?? 23,
    keep: keepOriginalResolution,
    targetDims,
    gop,
    deinterlace: true,
    zeroBFrames: lowLatency
  })

  // Downmix Japanese broadcast 5.1ch / dual-mono changes cleanly to stereo AAC,
  // and align initial audio PTS with video so fMP4 segments don't start with an audio gap.
  const audioFlags = buildAudioFlags({ audioBitrate, dualMonoMode: opts.dualMonoMode ?? 'both', includeResample: true })
  const lowLatencyMuxFlags = lowLatency ? ['-muxdelay', '0', '-flush_packets', '1'] : []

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
    ...buildHlsSegmentFlags(codec, outputDir),
    `${outputDir}/playlist.m3u8`
  ]

  return [
    '-y',
    ...buildHwPreInput(hwAccel),
    ...buildLiveInput({ inputUrl, mirakurunPriority, preInputFlags: audioPreInput(opts) }),
    // Optional audio mapping (`?`) prevents FFmpeg crashes on channels without an audio PID.
    ...buildAudioMapping(opts.audioTrackIndex ?? 0),
    ...buildGopFlags(preset.fps, gop, sizeFlag),
    ...videoFlags,
    ...audioFlags,
    ...hlsFlags
  ]
}

export type DirectStreamArgsOptions = AudioArgsOptions & {
  hwAccel: HwAccel
  codec: Codec
  quality: Quality
  inputUrl?: string
  mirakurunPriority?: number
  videoBitrate?: number
  audioBitrate?: number
}

/** Shared live direct-output core: input, mapping, GOP, zero-B-frame video and resampled audio. */
function buildDirectStreamCore(opts: DirectStreamArgsOptions, gopSeconds: number): string[] {
  const { hwAccel, codec, quality, inputUrl, mirakurunPriority = 0, audioBitrate = 128 } = opts
  const preset = QUALITY_PRESETS[quality]
  const gop = preset.fps * gopSeconds
  const sizeFlag = usesHwUpload(hwAccel) ? [] : ['-s', `${preset.width}x${preset.height}`]
  const videoFlags = buildVideoFlags({
    hwAccel,
    codec,
    videoBitrate: opts.videoBitrate ?? preset.bitrate,
    rateControl: 'vbr',
    qpValue: 23,
    keep: true,
    targetDims: { width: preset.width, height: preset.height },
    gop,
    deinterlace: true,
    zeroBFrames: true
  })
  return [
    '-y',
    ...buildHwPreInput(hwAccel),
    ...buildLiveInput({ inputUrl, mirakurunPriority, preInputFlags: audioPreInput(opts) }),
    ...buildAudioMapping(opts.audioTrackIndex ?? 0),
    ...buildGopFlags(preset.fps, gop, sizeFlag),
    ...videoFlags,
    ...buildAudioFlags({ audioBitrate, dualMonoMode: opts.dualMonoMode ?? 'both', includeResample: true })
  ]
}

/**
 * Build FFmpeg args for LL-HLS fragmented MP4 stdout output (consumed by LlHlsMuxer).
 * Emits ~0.33s moof+mdat parts with 2s keyframe intervals and zero B-frames.
 */
export function buildLlHlsFmp4Args(opts: DirectStreamArgsOptions): string[] {
  // 2s full segment (6 parts x ~0.33s)
  return [
    ...buildDirectStreamCore(opts, 2),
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
}

/**
 * Build FFmpeg args for KonomiTV-style direct MPEG-TS streaming over HTTP (mpegts.js).
 * Uses 1s GOP, zero B-frames, and immediate packet flushing for sub-1.5s latency.
 */
export function buildMpegtsArgs(opts: DirectStreamArgsOptions): string[] {
  // 1s keyframe interval for fast join & chasing
  return [
    ...buildDirectStreamCore(opts, 1),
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
}

export type RecordingHlsArgsOptions = AudioArgsOptions & {
  /** Absolute path to the recorded TS/MP4/MKV file used as input (ignored when `chase`). */
  inputPath: string
  /** Chase playback: read the growing `.tmp.ts` from stdin (`pipe:0`) and resample audio. */
  chase?: boolean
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
  const gop = preset.fps * segmentSeconds
  const sizeFlag = usesHwUpload(hwAccel) ? [] : ['-s', `${preset.width}x${preset.height}`]

  const videoFlags = buildVideoFlags({
    hwAccel,
    codec,
    videoBitrate: opts.videoBitrate ?? preset.bitrate,
    rateControl: 'vbr',
    qpValue: 23,
    keep: true,
    targetDims: { width: preset.width, height: preset.height },
    gop,
    deinterlace: true
  })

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
    ...buildHlsSegmentFlags(codec, outputDir),
    `${outputDir}/playlist.m3u8`
  ]

  return [
    '-y',
    ...buildHwPreInput(hwAccel),
    ...(opts.chase ? buildChaseInput(audioPreInput(opts)) : buildFileInput(inputPath, audioPreInput(opts))),
    ...buildAudioMapping(opts.audioTrackIndex ?? 0),
    ...buildGopFlags(preset.fps, gop, sizeFlag),
    ...videoFlags,
    ...buildAudioFlags({
      audioBitrate,
      dualMonoMode: opts.dualMonoMode ?? 'both',
      includeResample: opts.chase === true
    }),
    ...hlsFlags
  ]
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
    // The lavfi source is already 1080p: only VAAPI keeps its explicit scale_vaapi stage.
    targetDims: hwAccel === 'vaapi' ? RESOLUTION_DIMENSIONS.hd1080 : null,
    gop: 60,
    deinterlace: false
  })

  return [...input, ...videoFlags, '-an', '-f', 'null', '-']
}

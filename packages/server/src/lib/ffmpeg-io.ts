// FFmpeg input / container helpers (split from ffmpeg.ts): shared live (mirakc HTTP or pipe),
// file and chase (growing `.tmp.ts` via stdin) input builders, HLS segment naming, and the
// single-frame thumbnail extraction args. Pure functions.

import type { Codec } from '@server/lib/ffmpeg-video'

export type LiveInputOptions = {
  /** mirakc HTTP stream URL; omitted -> `pipe:0` (mock / synthetic streams). */
  inputUrl?: string | undefined
  /** X-Mirakurun-Priority header for direct HTTP input. Default: 0. */
  mirakurunPriority?: number
  /** Decoder flags that must precede `-i` (e.g. `-dual_mono_mode`). */
  preInputFlags?: readonly string[]
}

/** Live input: direct mirakc HTTP (no `-reconnect*`, which causes PTS discontinuities) or `pipe:0`. */
export function buildLiveInput(opts: LiveInputOptions): string[] {
  const { inputUrl, mirakurunPriority = 0, preInputFlags = [] } = opts
  if (!inputUrl) return [...preInputFlags, '-i', 'pipe:0']
  return [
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
    ...preInputFlags,
    '-i',
    inputUrl
  ]
}

/** Recorded file input (VOD HLS / post-recording encode). */
export function buildFileInput(inputPath: string, preInputFlags: readonly string[] = []): string[] {
  return ['-fflags', '+discardcorrupt', ...preInputFlags, '-i', inputPath]
}

/** Chase input: a growing MPEG-TS `.tmp.ts` streamed into stdin by the chase tailer. */
export function buildChaseInput(preInputFlags: readonly string[] = []): string[] {
  return ['-fflags', '+discardcorrupt', '-f', 'mpegts', ...preInputFlags, '-i', 'pipe:0']
}

/** HEVC -> fMP4 (`init.mp4` + `%06d.m4s`, Apple-compatible); AVC -> MPEG-TS `%06d.ts` segments. */
export function buildHlsSegmentFlags(codec: Codec, outputDir: string): string[] {
  return codec === 'hevc'
    ? [
        '-hls_segment_type',
        'fmp4',
        '-hls_fmp4_init_filename',
        'init.mp4',
        '-hls_segment_filename',
        `${outputDir}/%06d.m4s`
      ]
    : ['-hls_segment_filename', `${outputDir}/%06d.ts`]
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

// Post-recording file encode (Feature 7): pure FFmpeg argument builder plus the pure helpers the
// encode runner relies on (output naming, ffprobe summaries, dual-probe output validation,
// original-file retention planning and `-progress` parsing), and the abortable FFmpeg process
// runner (the only I/O in this module).

import path from 'node:path'
import {
  buildContainerArgs,
  type ContainerArgsOptions,
  type EncodeContainer,
  encodeContainer,
  type MappedTiming,
  mappedTiming
} from '@server/lib/encode-container'
import {
  buildHwPreInput,
  buildVideoFlags,
  type DbHwAccel,
  type HwAccel,
  RESOLUTION_DIMENSIONS,
  type Resolution,
  toFfmpegHwAccel
} from '@server/lib/ffmpeg-video'
import type { FfprobeJson } from '@server/lib/ffprobe'
import { RECORDING_MEDIA_EXT_RE } from '@server/lib/recording-files'

export type EncodeCodec = 'avc' | 'hevc' | 'vp9'
export type EncodeQualityLevel = 'high' | 'medium' | 'low'
export type EncodeRateControl = 'cbr' | 'vbr' | 'cqp'
export { type DbHwAccel, fromFfmpegHwAccel, toFfmpegHwAccel } from '@server/lib/ffmpeg-video'

/**
 * Keyframe interval (frames). Deliberately no `buildGopFlags` here: it forces `-r 30`, which would
 * duplicate frames of 29.97 fps broadcast sources in an archival file encode.
 */
export const ENCODE_GOP = 60

/** Simple-mode presets (mirrors the client settings presets so both modes resolve identically). */
export const SIMPLE_QUALITY_PRESETS: Record<
  EncodeQualityLevel,
  { rateControl: EncodeRateControl; bitrateKbps: number; qpValue: number }
> = {
  high: { rateControl: 'vbr', bitrateKbps: 6000, qpValue: 20 },
  medium: { rateControl: 'vbr', bitrateKbps: 3000, qpValue: 23 },
  low: { rateControl: 'vbr', bitrateKbps: 1500, qpValue: 28 }
}

export type EncodeProfileLike = {
  mode: 'simple' | 'advanced'
  codec: EncodeCodec
  quality: EncodeQualityLevel
  hwAccel: DbHwAccel
  rateControl: EncodeRateControl
  bitrateKbps: number
  qpValue: number
  keepOriginalResolution: boolean
  resolution: Resolution
}

export type EncodeJobArgsOptions = {
  inputPath: string
  outputPath: string
  profile: EncodeProfileLike
} & Partial<ContainerArgsOptions>

/** Effective rate control for a profile (simple mode resolves through the quality preset). */
export function resolveRateControl(profile: EncodeProfileLike): {
  rateControl: EncodeRateControl
  bitrateKbps: number
  qpValue: number
} {
  if (profile.mode === 'simple') return SIMPLE_QUALITY_PRESETS[profile.quality]
  return { rateControl: profile.rateControl, bitrateKbps: profile.bitrateKbps, qpValue: profile.qpValue }
}

function buildVp9Flags(profile: EncodeProfileLike): string[] {
  const { rateControl, bitrateKbps: n, qpValue } = resolveRateControl(profile)
  const filters = ['yadif=0:-1:0']
  if (!profile.keepOriginalResolution) {
    const { width, height } = RESOLUTION_DIMENSIONS[profile.resolution]
    filters.push(`scale=${width}:${height}:flags=bicubic`)
  }
  const rc =
    rateControl === 'cqp'
      ? ['-crf', String(Math.min(63, qpValue)), '-b:v', '0']
      : rateControl === 'cbr'
        ? ['-b:v', `${n}k`, '-minrate', `${n}k`, '-maxrate', `${n}k`]
        : ['-b:v', `${n}k`, '-maxrate', `${Math.round(n * 1.5)}k`]
  return [
    '-vf',
    filters.join(','),
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libvpx-vp9',
    '-row-mt',
    '1',
    '-deadline',
    'good',
    '-cpu-used',
    '4',
    ...rc
  ]
}

/**
 * FFmpeg args for a post-recording file encode into a faststart MP4 or an MKV written to `outputPath`
 * (always the temp path; the runner renames it after validation). Progress goes to stdout.
 */
export function buildEncodeJobArgs(opts: EncodeJobArgsOptions): string[] {
  const { inputPath, outputPath, profile } = opts
  const parts = buildContainerArgs({ ...opts, container: opts.container ?? encodeContainer() })
  if (profile.codec === 'vp9' && profile.hwAccel === 'amf') {
    throw new Error('unsupported_encoder: amf does not support vp9')
  }
  // VP9 is software-encoded (libvpx-vp9) except on QSV, which has a native vp9_qsv encoder.
  const softwareVp9 = profile.codec === 'vp9' && profile.hwAccel !== 'qsv'
  const hwAccel: HwAccel = softwareVp9 ? 'none' : toFfmpegHwAccel(profile.hwAccel)
  const input = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...buildHwPreInput(hwAccel),
    '-fflags',
    '+discardcorrupt',
    '-i',
    inputPath,
    ...parts.inputs
  ]

  let video: string[]
  if (softwareVp9) {
    video = buildVp9Flags(profile)
  } else {
    const { rateControl, bitrateKbps, qpValue } = resolveRateControl(profile)
    // `null` keeps the true source resolution on every backend (VAAPI/QSV skip their scale stage).
    const targetDims = profile.keepOriginalResolution ? null : RESOLUTION_DIMENSIONS[profile.resolution]
    video = buildVideoFlags({
      hwAccel,
      codec: profile.codec,
      videoBitrate: bitrateKbps,
      rateControl,
      qpValue,
      keep: profile.keepOriginalResolution,
      targetDims,
      gop: ENCODE_GOP,
      deinterlace: true
    })
  }

  return [
    ...input,
    ...parts.maps,
    ...video,
    '-g',
    String(ENCODE_GOP),
    ...parts.output,
    '-progress',
    'pipe:1',
    '-nostats',
    outputPath
  ]
}

// ---------------------------------------------------------------------------
// Output naming
// ---------------------------------------------------------------------------

function stemOf(mediaPath: string): string {
  return path.basename(mediaPath).replace(RECORDING_MEDIA_EXT_RE, '')
}

/** In-progress encode output: `<stem>.encode.<job8>.tmp.<ext>` next to the source. */
export function encodeTempOutputPath(
  inputPath: string,
  jobId: string,
  ext: EncodeContainer = encodeContainer()
): string {
  return path.join(path.dirname(inputPath), `${stemOf(inputPath)}.encode.${jobId.slice(0, 8)}.tmp.${ext}`)
}

/** Preferred final path `<stem>.<ext>`, or null when the source has that extension (would self-overwrite). */
export function preferredFinalOutputPath(inputPath: string, ext: EncodeContainer = encodeContainer()): string | null {
  if (path.extname(inputPath).toLowerCase() === `.${ext}`) return null
  return path.join(path.dirname(inputPath), `${stemOf(inputPath)}.${ext}`)
}

/** Collision-free final path `<stem>.enc.<job8>.<ext>`. */
export function fallbackFinalOutputPath(
  inputPath: string,
  jobId: string,
  ext: EncodeContainer = encodeContainer()
): string {
  return path.join(path.dirname(inputPath), `${stemOf(inputPath)}.enc.${jobId.slice(0, 8)}.${ext}`)
}

/** `<media>_thumb.jpg` sibling of a recording media file, or null for non-media paths. */
export function thumbnailPathFor(mediaPath: string): string | null {
  if (!RECORDING_MEDIA_EXT_RE.test(mediaPath)) return null
  return mediaPath.replace(RECORDING_MEDIA_EXT_RE, '_thumb.jpg')
}

/** Matches encode temp outputs swept on boot recovery. */
export const ENCODE_TEMP_OUTPUT_RE = /\.encode\.[0-9a-f]{8}\.tmp\.(mp4|mkv)$/i

// ---------------------------------------------------------------------------
// Dual-probe validation
// ---------------------------------------------------------------------------

export type ProbeSummary = {
  durationSec: number | null
  videoStreams: number
  audioStreams: number
  /** Per audio track, 0 when unknown. */
  audioChannels?: number[]
  /** Per subtitle track. */
  subtitleCodecs?: string[]
} & Partial<MappedTiming>

export function summarizeProbe(json: FfprobeJson): ProbeSummary {
  const raw = Number.parseFloat(json.format?.duration ?? '')
  const streams = Array.isArray(json.streams) ? json.streams : []
  const audio = streams.filter((s) => s.codec_type === 'audio')
  return {
    durationSec: Number.isFinite(raw) && raw > 0 ? raw : null,
    videoStreams: streams.filter((s) => s.codec_type === 'video').length,
    audioStreams: audio.length,
    ...mappedTiming(json),
    audioChannels: audio.map((s) => s.channels ?? 0),
    subtitleCodecs: streams.filter((s) => s.codec_type === 'subtitle').map((s) => s.codec_name ?? '')
  }
}

export const ENCODE_PROBE_ARGS = [
  '-show_entries',
  'format=duration,start_time:stream=codec_type,codec_name,channels,start_time'
] as const

/**
 * Validate the encoded output against the source before the destructive swap.
 * Returns null when acceptable, else a short machine-readable failure reason.
 */
export function validateEncodedOutput(input: {
  source: ProbeSummary
  output: ProbeSummary
  outputSizeBytes: number
  recordingDurationSec: number | null
  /** MKV: every source audio track must be present. */
  requireAllAudio?: boolean
  expectedSubtitles?: number
}): string | null {
  const { source, output, outputSizeBytes, recordingDurationSec } = input
  if (!(outputSizeBytes > 0)) return 'output_empty'
  if (output.videoStreams < 1) return 'output_no_video'
  const minAudio = input.requireAllAudio ? source.audioStreams : Math.min(1, source.audioStreams)
  if (output.audioStreams < minAudio) return 'output_audio_missing'
  if ((output.subtitleCodecs?.length ?? 0) < (input.expectedSubtitles ?? 0)) return 'output_subtitles_missing'
  const outDur = output.durationSec
  if (outDur === null || !Number.isFinite(outDur) || outDur <= 0) return 'output_duration_invalid'
  if (source.durationSec !== null && source.durationSec > 10) {
    if (outDur < source.durationSec * 0.95) return 'output_duration_short'
  } else if (recordingDurationSec !== null && recordingDurationSec > 10) {
    if (outDur < recordingDurationSec * 0.8) return 'output_duration_short'
  }
  return null
}

// ---------------------------------------------------------------------------
// `-progress pipe:1` parsing
// ---------------------------------------------------------------------------

/** Encoded position (seconds) from one `-progress` line, or null when the line carries none. */
export function parseProgressOutTimeSec(line: string): number | null {
  const eq = line.indexOf('=')
  if (eq <= 0) return null
  const key = line.slice(0, eq).trim()
  const value = line.slice(eq + 1).trim()
  // FFmpeg reports `out_time_ms` in microseconds too (historical misnomer).
  if (key === 'out_time_us' || key === 'out_time_ms') {
    const us = Number(value)
    return Number.isFinite(us) && us >= 0 ? us / 1_000_000 : null
  }
  if (key === 'out_time') {
    const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value)
    if (!m) return null
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  }
  return null
}

/** Percent (0..99.9) for a position; 100 is reserved for the committed swap. */
export function progressPercent(positionSec: number, totalSec: number | null): number | null {
  if (totalSec === null || !(totalSec > 0)) return null
  return Math.max(0, Math.min(99.9, (positionSec / totalSec) * 100))
}

// ---------------------------------------------------------------------------
// Original file retention (decided inside the swap transaction)
// ---------------------------------------------------------------------------

/**
 * `deleteOriginal`: drop the source and any previously preserved original (durably queued).
 * Otherwise keep the FIRST original (`originalFilePath`) and only queue an intermediate re-encode
 * output for deletion, so repeated encodes never accumulate files nor lose the broadcast `.ts`.
 */
export function planOriginalRetention(input: {
  deleteOriginal: boolean
  sourcePath: string
  prevOriginalPath: string | null
  finalPath: string
}): { nextOriginalFilePath: string | null; pendingDeletes: string[] } {
  const { deleteOriginal, sourcePath, prevOriginalPath, finalPath } = input
  if (deleteOriginal) {
    const candidates = [sourcePath, prevOriginalPath].filter((p): p is string => !!p && p !== finalPath)
    return { nextOriginalFilePath: null, pendingDeletes: [...new Set(candidates)] }
  }
  const pendingDeletes =
    prevOriginalPath && sourcePath !== prevOriginalPath && sourcePath !== finalPath ? [sourcePath] : []
  return { nextOriginalFilePath: prevOriginalPath ?? sourcePath, pendingDeletes }
}

// ---------------------------------------------------------------------------
// Abortable FFmpeg process runner
// ---------------------------------------------------------------------------

export type EncodeProcessResult = { exitCode: number | null; stderrTail: string }
export type EncodeProcessRunner = (
  args: string[],
  signal: AbortSignal,
  onProgressLine: (line: string) => void
) => Promise<EncodeProcessResult>

const STDERR_TAIL_CHARS = 2048
const KILL_GRACE_MS = 5_000

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder()
  let buf = ''
  const reader = stream.getReader()
  try {
    for (;;) {
      const { value: chunk, done } = await reader.read()
      if (done) break
      buf += decoder.decode(chunk, { stream: true })
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        onLine(buf.slice(0, nl))
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
      }
      if (buf.length > 64 * 1024) buf = ''
    }
  } catch {
    // Stream closed abruptly (process killed).
  }
  if (buf) onLine(buf)
}

/** Spawn `ffmpeg <args>`; abort sends SIGTERM -> 5s -> SIGKILL. Resolves once the process exited. */
export const spawnEncodeProcess: EncodeProcessRunner = async (args, signal, onProgressLine) => {
  if (signal.aborted) return { exitCode: null, stderrTail: 'aborted' }
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(['ffmpeg', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  } catch (err) {
    return { exitCode: null, stderrTail: err instanceof Error ? err.message : 'spawn_failed' }
  }
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => {
    try {
      proc.kill('SIGTERM')
    } catch {
      // already exited
    }
    killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // already exited
      }
    }, KILL_GRACE_MS)
    killTimer.unref?.()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  let tail = ''
  try {
    const [exitCode] = await Promise.all([
      proc.exited,
      readLines(proc.stdout as ReadableStream<Uint8Array>, onProgressLine),
      readLines(proc.stderr as ReadableStream<Uint8Array>, (line) => {
        tail = `${tail}${line}\n`.slice(-STDERR_TAIL_CHARS)
      })
    ])
    return { exitCode, stderrTail: tail.trim() }
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (killTimer) clearTimeout(killTimer)
  }
}

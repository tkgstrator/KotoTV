// Transcoder: wraps a single FFmpeg process fed directly from a mirakc HTTP URL,
// a local recording file, or a synthetic ReadableStream (MIRAKC_MOCK_STREAM).
// All encoder flag tuning lives in lib/ffmpeg.ts — never add flags here.

import {
  buildFfmpegArgs,
  buildLlHlsFmp4Args,
  buildMpegtsArgs,
  type Codec,
  type HwAccel,
  type Quality
} from '@server/lib/ffmpeg'
import { logger } from '@server/lib/logger'
import type { StreamMode } from '@server/schemas/stream.dto'
import { LlHlsMuxer } from '@server/services/ll-hls-muxer'
import { MpegtsHub } from '@server/services/mpegts-hub'

type DebugLogger = { debug: (msg: string | object, ...args: unknown[]) => void }

export type TranscoderStats = {
  frame: number
  fps: number
  bitrateKbps: number
  droppedFrames: number
  /** Unix timestamp (ms) when these stats were last updated. */
  updatedAt: number
}

export type TranscoderHandle = {
  /** Gracefully terminate FFmpeg (SIGTERM -> 3s -> SIGKILL) and clean up. Idempotent. */
  abort: () => Promise<void>
  /** Resolves with the FFmpeg exit code when the process terminates. */
  exited: Promise<number>
  /** Synchronous check whether FFmpeg has already exited. */
  hasExited: () => boolean
  /** Exit code once terminated, or null while running. */
  getExitCode: () => number | null
  /** Resolves when playlist.m3u8 exists in outputDir; rejects early if FFmpeg dies or times out. */
  waitForPlaylist: (timeoutMs: number) => Promise<void>
  /** Returns a snapshot of the latest FFmpeg progress stats. Always safe to call. */
  getStats: () => TranscoderStats
  /** Present when mode === 'll-hls'. */
  llHls?: LlHlsMuxer
  /** Present when mode === 'mpegts'. */
  mpegts?: MpegtsHub
}

export type StartTranscoderOpts = {
  sessionId: string
  /** Absolute path to the session output directory. Must exist before calling. */
  outputDir: string
  /** Direct mirakc HTTP stream URL (preferred for live). */
  inputUrl?: string
  /** Fallback MPEG-TS ReadableStream (used when MIRAKC_MOCK_STREAM=true). */
  source?: ReadableStream<Uint8Array>
  /** Optional cleanup callback for mock source. */
  cancelSource?: () => Promise<void>
  hwAccel: HwAccel
  codec: Codec
  quality: Quality
  /** Live delivery mode (default 'hls'). */
  mode?: StreamMode
}

export type StartFileTranscoderOpts = {
  sessionId: string
  outputDir: string
  args: string[]
}

const MAX_STDERR_BUFFER_CHARS = 64 * 1024
const KILL_GRACE_MS = 3_000

const STATS_RE =
  /frame=\s*(\d+)\s+fps=\s*([\d.]+)\s+q=\S+(?:\s+L?size=\s*\S+\s+time=\S+\s+bitrate=\s*(?:([\d.]+)kbits\/s|N\/A))?(?:.*?drop(?:ped)?=\s*(\d+))?/g

const HTTP_STATUS_RE = /Server returned (\d{3})\b/i

/**
 * Spawn FFmpeg for a live HLS session.
 * Uses direct HTTP URL input when `inputUrl` is supplied; falls back to stdin
 * pipe only for `source` (synthetic mock streams).
 */
export function startTranscoder(opts: StartTranscoderOpts): TranscoderHandle {
  const { sessionId, outputDir, inputUrl, source, cancelSource, hwAccel, codec, quality, mode = 'hls' } = opts

  if (mode === 'll-hls') {
    const args = buildLlHlsFmp4Args({
      hwAccel,
      codec,
      quality,
      ...(inputUrl !== undefined ? { inputUrl } : {})
    })
    return spawnFfmpegTranscoder({
      moduleName: 'transcoder-llhls',
      sessionId,
      outputDir,
      args,
      llHls: new LlHlsMuxer(),
      ...(!inputUrl && source !== undefined ? { source } : {}),
      ...(!inputUrl && cancelSource !== undefined ? { cancelSource } : {})
    })
  }

  if (mode === 'mpegts') {
    const args = buildMpegtsArgs({
      hwAccel,
      codec,
      quality,
      ...(inputUrl !== undefined ? { inputUrl } : {})
    })
    return spawnFfmpegTranscoder({
      moduleName: 'transcoder-mpegts',
      sessionId,
      outputDir,
      args,
      mpegts: new MpegtsHub(),
      ...(!inputUrl && source !== undefined ? { source } : {}),
      ...(!inputUrl && cancelSource !== undefined ? { cancelSource } : {})
    })
  }

  const isLow = mode === 'hls-low'
  const args = buildFfmpegArgs({
    hwAccel,
    codec,
    quality,
    outputDir,
    segmentSeconds: isLow ? 1 : 2,
    listSize: isLow ? 8 : 6,
    lowLatency: isLow,
    ...(inputUrl !== undefined ? { inputUrl } : {})
  })
  return spawnFfmpegTranscoder({
    moduleName: 'transcoder',
    sessionId,
    outputDir,
    args,
    minPlaylistSegments: 2,
    ...(!inputUrl && source !== undefined ? { source } : {}),
    ...(!inputUrl && cancelSource !== undefined ? { cancelSource } : {})
  })
}

/**
 * Spawn FFmpeg for a file-backed VOD HLS transcode (no stdin pipe).
 */
export function startFileTranscoder(opts: StartFileTranscoderOpts): TranscoderHandle {
  return spawnFfmpegTranscoder({
    moduleName: 'transcoder-recording',
    sessionId: opts.sessionId,
    outputDir: opts.outputDir,
    args: opts.args
  })
}

// ---------------------------------------------------------------------------
// Shared process wrapper
// ---------------------------------------------------------------------------

function spawnFfmpegTranscoder(opts: {
  moduleName: string
  sessionId: string
  outputDir: string
  args: string[]
  minPlaylistSegments?: number
  llHls?: LlHlsMuxer
  mpegts?: MpegtsHub
  source?: ReadableStream<Uint8Array>
  cancelSource?: () => Promise<void>
}): TranscoderHandle {
  const { moduleName, sessionId, outputDir, args, minPlaylistSegments = 1, llHls, mpegts, source, cancelSource } = opts
  const childLogger = logger.child({ module: moduleName, sessionId })

  childLogger.debug({ args }, 'spawning ffmpeg')

  const needsStdout = Boolean(llHls || mpegts)
  const proc = Bun.spawn(['ffmpeg', ...args], {
    stdin: source ? 'pipe' : 'ignore',
    stdout: needsStdout ? 'pipe' : 'ignore',
    stderr: 'pipe'
  })

  if (needsStdout && proc.stdout && typeof proc.stdout !== 'number') {
    const stdoutReader = proc.stdout.getReader()
    const stdoutPump = (async () => {
      try {
        for (;;) {
          const { value, done } = await stdoutReader.read()
          if (done) break
          if (value && value.length > 0) {
            llHls?.push(value)
            mpegts?.push(value)
          }
        }
      } catch (err) {
        childLogger.debug({ err }, 'stdout pump error')
      } finally {
        llHls?.close()
        mpegts?.close()
      }
    })()
    stdoutPump.catch(() => {})
  }

  let exitedFlag = false
  let exitCodeValue: number | null = null
  let detectedHttpStatus: number | null = null
  let lastErrorLine: string | null = null

  const exited = proc.exited.then((code) => {
    exitedFlag = true
    exitCodeValue = code
    return code
  })

  let latestStats: TranscoderStats = {
    frame: 0,
    fps: 0,
    bitrateKbps: 0,
    droppedFrames: 0,
    updatedAt: Date.now()
  }

  pipeStderrToLogger(proc.stderr, childLogger, (line) => {
    const httpMatch = HTTP_STATUS_RE.exec(line)
    if (httpMatch?.[1]) {
      detectedHttpStatus = Number.parseInt(httpMatch[1], 10)
    }
    if (/error|failed|refused|returned 4\d\d|returned 5\d\d|no such file|invalid/i.test(line)) {
      lastErrorLine = line.slice(0, 240)
    }

    STATS_RE.lastIndex = 0
    let last: RegExpExecArray | null = null
    while (true) {
      const m = STATS_RE.exec(line)
      if (m === null) break
      if (Number.parseFloat(m[2] ?? '0') > 0) last = m
    }
    if (last) {
      latestStats = {
        frame: Number.parseInt(last[1] ?? '0', 10),
        fps: Math.round(Number.parseFloat(last[2] ?? '0')),
        bitrateKbps: last[3] !== undefined ? Math.round(Number.parseFloat(last[3])) : latestStats.bitrateKbps,
        droppedFrames: last[4] !== undefined ? Number.parseInt(last[4], 10) : latestStats.droppedFrames,
        updatedAt: Date.now()
      }
    }
  })

  let aborted = false
  const reader = source ? source.getReader() : null

  if (reader && proc.stdin && typeof proc.stdin !== 'number') {
    const stdinSink = proc.stdin
    const pumpDone = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done || aborted) break
          await stdinSink.write(value)
        }
      } catch (err) {
        childLogger.debug({ err }, 'stdin pump error')
      } finally {
        try {
          stdinSink.end()
        } catch {
          // stdin may already be closed
        }
      }
    })()
    pumpDone.catch(() => {})
  }

  let abortPromise: Promise<void> | null = null

  const abort = (): Promise<void> => {
    if (abortPromise) return abortPromise
    abortPromise = (async () => {
      aborted = true

      if (reader) {
        await reader.cancel().catch(() => {})
      }
      if (cancelSource) {
        await cancelSource().catch(() => {})
      }

      if (!exitedFlag) {
        try {
          proc.kill('SIGTERM')
        } catch {
          // already exited
        }
        const terminated = await Promise.race([exited.then(() => true), sleep(KILL_GRACE_MS).then(() => false)])
        if (!terminated && !exitedFlag) {
          try {
            proc.kill('SIGKILL')
          } catch {
            // already dead
          }
        }
      }

      await exited.catch(() => {})
      llHls?.close()
      mpegts?.close()
    })()
    return abortPromise
  }

  const playlistPath = `${outputDir}/playlist.m3u8`

  const isPlaylistReady = async (requiredSegments: number): Promise<boolean> => {
    const file = Bun.file(playlistPath)
    if (!(await file.exists())) return false
    if (requiredSegments <= 1) return true
    try {
      const content = await file.text()
      if (content.includes('#EXT-X-ENDLIST')) return true
      const segCount = (content.match(/^#EXTINF:/gm) ?? []).length
      return segCount >= requiredSegments
    } catch {
      return false
    }
  }

  const waitForPlaylist = async (timeoutMs: number): Promise<void> => {
    if (llHls) {
      const ok = await Promise.race([llHls.waitForReady(timeoutMs), exited.then(() => false)])
      if (ok) return
      if (exitedFlag) {
        if (detectedHttpStatus === 503) throw new Error('tuner_busy')
        if (detectedHttpStatus === 404) throw new Error('channel_not_found')
        throw new Error(
          lastErrorLine
            ? `ffmpeg_exited_${exitCodeValue ?? 'unknown'}: ${lastErrorLine}`
            : `ffmpeg_exited_${exitCodeValue ?? 'unknown'}`
        )
      }
      throw new Error('playlist_timeout')
    }

    if (mpegts) {
      const ok = await Promise.race([mpegts.waitForReady(timeoutMs), exited.then(() => false)])
      if (ok) return
      if (exitedFlag) {
        if (detectedHttpStatus === 503) throw new Error('tuner_busy')
        if (detectedHttpStatus === 404) throw new Error('channel_not_found')
        throw new Error(
          lastErrorLine
            ? `ffmpeg_exited_${exitCodeValue ?? 'unknown'}: ${lastErrorLine}`
            : `ffmpeg_exited_${exitCodeValue ?? 'unknown'}`
        )
      }
      throw new Error('playlist_timeout')
    }

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await isPlaylistReady(minPlaylistSegments)) return
      if (exitedFlag) {
        if (await isPlaylistReady(1)) return
        if (detectedHttpStatus === 503) throw new Error('tuner_busy')
        if (detectedHttpStatus === 404) throw new Error('channel_not_found')
        throw new Error(
          lastErrorLine
            ? `ffmpeg_exited_${exitCodeValue ?? 'unknown'}: ${lastErrorLine}`
            : `ffmpeg_exited_${exitCodeValue ?? 'unknown'}`
        )
      }
      await Promise.race([sleep(100), exited])
    }
    if (await isPlaylistReady(1)) return
    throw new Error('playlist_timeout')
  }

  return {
    abort,
    exited,
    hasExited: () => exitedFlag,
    getExitCode: () => exitCodeValue,
    waitForPlaylist,
    getStats: () => ({ ...latestStats }),
    ...(llHls ? { llHls } : {}),
    ...(mpegts ? { mpegts } : {})
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function pipeStderrToLogger(
  stderr: ReadableStream<Uint8Array>,
  childLogger: DebugLogger,
  onLine?: (line: string) => void
): Promise<void> {
  const decoder = new TextDecoder()
  const reader = stderr.getReader()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > MAX_STDERR_BUFFER_CHARS) {
        buffer = buffer.slice(-MAX_STDERR_BUFFER_CHARS)
      }
      const lines = buffer.split(/[\r\n]+/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) {
          childLogger.debug(line)
          onLine?.(line)
        }
      }
    }
    if (buffer.trim()) {
      childLogger.debug(buffer)
      onLine?.(buffer)
    }
  } catch {
    // Stream closed abruptly; nothing to do
  }
}

// Transcoder: wraps a single FFmpeg process fed directly from a mirakc HTTP URL,
// a local recording file, or a synthetic ReadableStream (MIRAKC_MOCK_STREAM).
// All encoder flag tuning lives in lib/ffmpeg*.ts — never add flags here.
// Process I/O helpers (stderr, stdin pump, playlist readiness) live in transcoder-io.ts.

import {
  type AudioArgsOptions,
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
import {
  createStderrDiagnostics,
  inspectStderrLine,
  pipeStderrToLogger,
  pumpStdinWithBackpressure,
  settleWithin,
  sleep,
  type TranscoderStats,
  transcoderExitError,
  waitForDiskPlaylist
} from '@server/services/transcoder-io'

export type { TranscoderStats }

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

export type StartTranscoderOpts = AudioArgsOptions & {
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
  /** Chase playback: growing `.tmp.ts` bytes piped into stdin (args must read `pipe:0`). */
  source?: ReadableStream<Uint8Array>
  /** Idempotent cleanup of `source` (closes the chase tailer's file handle). */
  cancelSource?: () => Promise<void>
}

const KILL_GRACE_MS = 3_000
const PUMP_SETTLE_MS = 1_000
const STDERR_SETTLE_MS = 500

function audioArgsOf(opts: AudioArgsOptions): AudioArgsOptions {
  return {
    ...(opts.audioTrackIndex !== undefined ? { audioTrackIndex: opts.audioTrackIndex } : {}),
    ...(opts.dualMonoMode !== undefined ? { dualMonoMode: opts.dualMonoMode } : {}),
    ...(opts.enableAacDualMono !== undefined ? { enableAacDualMono: opts.enableAacDualMono } : {})
  }
}

/**
 * Spawn FFmpeg for a live HLS session.
 * Uses direct HTTP URL input when `inputUrl` is supplied; falls back to stdin
 * pipe only for `source` (synthetic mock streams).
 */
export function startTranscoder(opts: StartTranscoderOpts): TranscoderHandle {
  const { sessionId, outputDir, inputUrl, source, cancelSource, hwAccel, codec, quality, mode = 'hls' } = opts
  const audio = audioArgsOf(opts)

  if (mode === 'll-hls') {
    const args = buildLlHlsFmp4Args({
      ...audio,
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
      ...audio,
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
    ...audio,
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
 * Spawn FFmpeg for a file-backed VOD HLS transcode (no stdin pipe), or a chase transcode fed from
 * `source` through stdin with chunk-flushed backpressure.
 */
export function startFileTranscoder(opts: StartFileTranscoderOpts): TranscoderHandle {
  return spawnFfmpegTranscoder({
    moduleName: opts.source ? 'transcoder-chase' : 'transcoder-recording',
    sessionId: opts.sessionId,
    outputDir: opts.outputDir,
    args: opts.args,
    ...(opts.source !== undefined ? { source: opts.source } : {}),
    ...(opts.cancelSource !== undefined ? { cancelSource: opts.cancelSource } : {})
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
  const diag = createStderrDiagnostics()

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

  const stderrDone = pipeStderrToLogger(proc.stderr, childLogger, (line) => {
    const next = inspectStderrLine(line, diag, latestStats)
    if (next) latestStats = next
  })

  let aborted = false
  const reader = source ? source.getReader() : null
  let pumpDone: Promise<unknown> = Promise.resolve()
  let teardownPromise: Promise<void> | null = null

  // One idempotent teardown for abort(), process exit and stdin failure: stop the pump, release the
  // source (chase tailer awaits its in-flight read before closing the fd), terminate + reap FFmpeg,
  // drain stderr and close the in-memory muxers.
  const teardown = (): Promise<void> => {
    if (teardownPromise) return teardownPromise
    teardownPromise = (async () => {
      aborted = true
      if (reader) await reader.cancel().catch(() => {})
      await settleWithin(pumpDone, PUMP_SETTLE_MS)
      if (cancelSource) await cancelSource().catch(() => {})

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
      await settleWithin(stderrDone, STDERR_SETTLE_MS)
      llHls?.close()
      mpegts?.close()
    })()
    return teardownPromise
  }

  if (reader && proc.stdin && typeof proc.stdin !== 'number') {
    const pump = pumpStdinWithBackpressure(reader, proc.stdin, () => aborted, childLogger)
    pumpDone = pump
    pump.then((result) => {
      if (result === 'error' && !exitedFlag) {
        childLogger.warn('stdin pump failed — tearing down ffmpeg')
        void teardown()
      }
    })
  }

  // Natural exit also releases the source (closes the chase fd) and reaps stderr.
  exited.then(() => {
    void teardown()
  })

  const abort = (): Promise<void> => teardown()

  const exitError = () => transcoderExitError(diag, exitCodeValue)

  const waitForPlaylist = async (timeoutMs: number): Promise<void> => {
    const muxer = llHls ?? mpegts
    if (muxer) {
      const ok = await Promise.race([muxer.waitForReady(timeoutMs), exited.then(() => false)])
      if (ok) return
      if (exitedFlag) throw exitError()
      throw new Error('playlist_timeout')
    }
    await waitForDiskPlaylist({
      playlistPath: `${outputDir}/playlist.m3u8`,
      minSegments: minPlaylistSegments,
      timeoutMs,
      exited,
      hasExited: () => exitedFlag,
      exitError
    })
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

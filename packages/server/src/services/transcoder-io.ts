// Transcoder process I/O helpers (split from transcoder.ts): stderr line logging + stats parsing,
// stdin pumping with write backpressure, exit-error classification and disk playlist readiness.

export type DebugLogger = { debug: (msg: string | object, ...args: unknown[]) => void }

export type TranscoderStats = {
  frame: number
  fps: number
  bitrateKbps: number
  droppedFrames: number
  /** Unix timestamp (ms) when these stats were last updated. */
  updatedAt: number
}

const MAX_STDERR_BUFFER_CHARS = 64 * 1024

const STATS_RE =
  /frame=\s*(\d+)\s+fps=\s*([\d.]+)\s+q=\S+(?:\s+L?size=\s*\S+\s+time=\S+\s+bitrate=\s*(?:([\d.]+)kbits\/s|N\/A))?(?:.*?drop(?:ped)?=\s*(\d+))?/g

const HTTP_STATUS_RE = /Server returned (\d{3})\b/i
const ERROR_LINE_RE = /error|failed|refused|returned 4\d\d|returned 5\d\d|no such file|invalid/i

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Read FFmpeg stderr line by line (bounded buffer), logging at debug and forwarding each line. */
export async function pipeStderrToLogger(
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

/** Diagnostics accumulated from stderr, used to classify an early FFmpeg exit. */
export type StderrDiagnostics = { httpStatus: number | null; lastErrorLine: string | null }

export function createStderrDiagnostics(): StderrDiagnostics {
  return { httpStatus: null, lastErrorLine: null }
}

/** Update diagnostics from one stderr line and return refreshed stats when the line carries progress. */
export function inspectStderrLine(
  line: string,
  diag: StderrDiagnostics,
  prev: TranscoderStats
): TranscoderStats | null {
  const httpMatch = HTTP_STATUS_RE.exec(line)
  if (httpMatch?.[1]) diag.httpStatus = Number.parseInt(httpMatch[1], 10)
  if (ERROR_LINE_RE.test(line)) diag.lastErrorLine = line.slice(0, 240)

  STATS_RE.lastIndex = 0
  let last: RegExpExecArray | null = null
  while (true) {
    const m = STATS_RE.exec(line)
    if (m === null) break
    if (Number.parseFloat(m[2] ?? '0') > 0) last = m
  }
  if (!last) return null
  return {
    frame: Number.parseInt(last[1] ?? '0', 10),
    fps: Math.round(Number.parseFloat(last[2] ?? '0')),
    bitrateKbps: last[3] !== undefined ? Math.round(Number.parseFloat(last[3])) : prev.bitrateKbps,
    droppedFrames: last[4] !== undefined ? Number.parseInt(last[4], 10) : prev.droppedFrames,
    updatedAt: Date.now()
  }
}

/** Map an exited FFmpeg to a stable error: tuner_busy (503), channel_not_found (404) or ffmpeg_exited_<code>. */
export function transcoderExitError(diag: StderrDiagnostics, exitCode: number | null): Error {
  if (diag.httpStatus === 503) return new Error('tuner_busy')
  if (diag.httpStatus === 404) return new Error('channel_not_found')
  const base = `ffmpeg_exited_${exitCode ?? 'unknown'}`
  return new Error(diag.lastErrorLine ? `${base}: ${diag.lastErrorLine}` : base)
}

export type StdinSink = {
  write: (chunk: Uint8Array) => number | Promise<number>
  /** Bun FileSink: push buffered bytes to the pipe (awaited per chunk for real backpressure). */
  flush?: () => number | Promise<number>
  end: () => unknown
}

export type StdinPumpResult = 'eof' | 'aborted' | 'error'

/**
 * Pump `reader` into FFmpeg stdin, awaiting every write + flush (chunk-flushed backpressure keeps
 * memory at O(chunk)). Stops on EOF, error or `isAborted()`, and always ends stdin. Never rejects.
 */
export async function pumpStdinWithBackpressure(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stdinSink: StdinSink,
  isAborted: () => boolean,
  log: DebugLogger
): Promise<StdinPumpResult> {
  let result: StdinPumpResult = 'eof'
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (isAborted()) {
        result = 'aborted'
        break
      }
      if (done) break
      if (!value || value.byteLength === 0) continue
      await stdinSink.write(value)
      if (stdinSink.flush) await stdinSink.flush()
    }
  } catch (err) {
    result = isAborted() ? 'aborted' : 'error'
    log.debug({ err }, 'stdin pump error')
  } finally {
    try {
      const ended = stdinSink.end()
      if (ended instanceof Promise) ended.catch(() => {})
    } catch {
      // stdin may already be closed
    }
  }
  return result
}

/** Resolve `promise` or give up after `ms` (never rejects). Returns true when it settled in time. */
export async function settleWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true
      ),
      timeout
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function isPlaylistReady(playlistPath: string, requiredSegments: number): Promise<boolean> {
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

/**
 * Poll until `playlistPath` lists `minSegments` segments (or ENDLIST). Rejects with the classified
 * exit error when FFmpeg dies first, or `playlist_timeout` after `timeoutMs`.
 */
export async function waitForDiskPlaylist(opts: {
  playlistPath: string
  minSegments: number
  timeoutMs: number
  exited: Promise<number>
  hasExited: () => boolean
  exitError: () => Error
}): Promise<void> {
  const { playlistPath, minSegments, timeoutMs, exited, hasExited, exitError } = opts
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isPlaylistReady(playlistPath, minSegments)) return
    if (hasExited()) {
      if (await isPlaylistReady(playlistPath, 1)) return
      throw exitError()
    }
    await Promise.race([sleep(100), exited])
  }
  if (await isPlaylistReady(playlistPath, 1)) return
  throw new Error('playlist_timeout')
}

// Bounded FFmpeg runner for small text output on stdout: SIGTERM -> 2s -> SIGKILL on timeout or
// oversized output, both pipes always drained, and a typed error code for safe logging.

const KILL_GRACE_MS = 2_000
const STDERR_TAIL_CHARS = 2_048

export type FfmpegCaptureErrorCode = 'spawn_failed' | 'timeout' | 'exit' | 'output_too_large'

export class FfmpegCaptureError extends Error {
  constructor(
    readonly code: FfmpegCaptureErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'FfmpegCaptureError'
  }
}

export type FfmpegCaptureLimits = { timeoutMs: number; maxBytes: number }

async function drain(stream: ReadableStream<Uint8Array>, onChunk: (chunk: Uint8Array) => void): Promise<void> {
  const reader = stream.getReader()
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) onChunk(r.value)
  } catch {
    // Pipe torn down by the kill; the exit status decides the outcome.
  }
}

/** Run `ffmpeg <args>` and return its stdout as UTF-8. Rejects with `FfmpegCaptureError`. */
export async function runFfmpegCapture(args: readonly string[], limits: FfmpegCaptureLimits): Promise<string> {
  let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
  try {
    proc = Bun.spawn(['ffmpeg', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  } catch (err) {
    throw new FfmpegCaptureError('spawn_failed', err instanceof Error ? err.message : 'ffmpeg spawn failed')
  }

  let failure: FfmpegCaptureErrorCode | null = null
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const terminate = (code: FfmpegCaptureErrorCode) => {
    if (failure) return
    failure = code
    proc.kill('SIGTERM')
    killTimer = setTimeout(() => proc.kill('SIGKILL'), KILL_GRACE_MS)
  }
  const timeout = setTimeout(() => terminate('timeout'), limits.timeoutMs)

  const chunks: Uint8Array[] = []
  let total = 0
  let stderrTail = ''
  const decoder = new TextDecoder()
  try {
    const [, , exitCode] = await Promise.all([
      drain(proc.stdout, (chunk) => {
        total += chunk.byteLength
        if (total > limits.maxBytes) terminate('output_too_large')
        else chunks.push(chunk)
      }),
      drain(proc.stderr, (chunk) => {
        stderrTail = (stderrTail + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL_CHARS)
      }),
      proc.exited
    ])
    if (failure) throw new FfmpegCaptureError(failure, `ffmpeg ${failure}`)
    if (exitCode !== 0) throw new FfmpegCaptureError('exit', `ffmpeg exited ${exitCode}: ${stderrTail.trim()}`)
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    clearTimeout(timeout)
    clearTimeout(killTimer)
  }
}

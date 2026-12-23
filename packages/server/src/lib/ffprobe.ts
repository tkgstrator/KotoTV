// Shared timeout-safe ffprobe runner (media-probe audio tracks, encode-runner source/output checks).
// Guarantees: SIGTERM -> 2s -> SIGKILL on timeout/abort, bounded stdout (1 MiB) and stderr tail,
// and a typed error code so callers never log raw process objects.

export const FFPROBE_STDOUT_CAP_BYTES = 1024 * 1024
const STDERR_TAIL_CHARS = 2048
const KILL_GRACE_MS = 2_000

export type FfprobeStream = {
  index?: number
  codec_type?: string
  codec_name?: string
  channels?: number
  channel_layout?: string
  tags?: Record<string, string>
  disposition?: Record<string, number>
  [key: string]: unknown
}

export type FfprobeJson = {
  streams?: FfprobeStream[]
  format?: { duration?: string; [key: string]: unknown }
  [key: string]: unknown
}

export type FfprobeErrorCode = 'spawn_failed' | 'timeout' | 'aborted' | 'exit' | 'output_too_large' | 'invalid_json'

export class FfprobeError extends Error {
  constructor(
    readonly code: FfprobeErrorCode,
    message: string,
    readonly exitCode: number | null = null
  ) {
    super(message)
    this.name = 'FfprobeError'
  }
}

/** Finite positive `format.duration` in seconds, else null. */
export function ffprobeDurationSec(json: FfprobeJson): number | null {
  const value = Number.parseFloat(json.format?.duration ?? '')
  return Number.isFinite(value) && value > 0 ? value : null
}

async function readCapped(stream: ReadableStream<Uint8Array>, capBytes: number, onOverflow: () => void) {
  const chunks: Uint8Array[] = []
  let total = 0
  let overflowed = false
  const reader = stream.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (overflowed || !value) continue
      total += value.byteLength
      if (total > capBytes) {
        overflowed = true
        onOverflow()
        continue
      }
      chunks.push(value)
    }
  } catch {
    // Stream closed abruptly (process killed); keep what we have.
  }
  return { text: Buffer.concat(chunks).toString('utf8'), overflowed }
}

/**
 * Run `ffprobe -v error -print_format json <extraArgs> <filePath>` and parse its JSON output.
 * Rejects with `FfprobeError` on spawn failure, timeout, abort, non-zero exit, oversized or invalid output.
 */
export async function runFfprobeJson(
  filePath: string,
  extraArgs: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<FfprobeJson> {
  if (signal?.aborted) throw new FfprobeError('aborted', 'ffprobe aborted before start')
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(['ffprobe', '-v', 'error', '-print_format', 'json', ...extraArgs, filePath], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe'
    })
  } catch (err) {
    throw new FfprobeError('spawn_failed', err instanceof Error ? err.message : 'ffprobe spawn failed')
  }

  let failure: FfprobeErrorCode | null = null
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const terminate = (code: FfprobeErrorCode) => {
    if (failure) return
    failure = code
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
  const timeout = setTimeout(() => terminate('timeout'), timeoutMs)
  timeout.unref?.()
  const onAbort = () => terminate('aborted')
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const stdout = proc.stdout as ReadableStream<Uint8Array>
    const stderr = proc.stderr as ReadableStream<Uint8Array>
    const [out, err, exitCode] = await Promise.all([
      readCapped(stdout, FFPROBE_STDOUT_CAP_BYTES, () => terminate('output_too_large')),
      readCapped(stderr, FFPROBE_STDOUT_CAP_BYTES, () => {}),
      proc.exited
    ])
    if (failure) throw new FfprobeError(failure, `ffprobe ${failure}`, exitCode)
    if (exitCode !== 0) {
      const tail = err.text.trim().slice(-STDERR_TAIL_CHARS)
      throw new FfprobeError(
        'exit',
        tail ? `ffprobe exited ${exitCode}: ${tail}` : `ffprobe exited ${exitCode}`,
        exitCode
      )
    }
    try {
      const parsed: unknown = JSON.parse(out.text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      return parsed as FfprobeJson
    } catch {
      throw new FfprobeError('invalid_json', 'ffprobe returned invalid JSON', exitCode)
    }
  } finally {
    clearTimeout(timeout)
    if (killTimer) clearTimeout(killTimer)
    signal?.removeEventListener('abort', onAbort)
  }
}

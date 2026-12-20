// Poison-safe buffered MPEG-TS recording writer, disk error classification, free-space check
// and the mirakc reconnect loop that pumps a live TS stream into a `.tmp.ts` file.

import { type FileHandle, open, stat, statfs, truncate } from 'node:fs/promises'
import type { TsPacketStats } from '@server/services/recording-types'
import { createStatsCheckpointer, TsPacketScanner } from '@server/services/ts-packet-scanner'
import type { Logger } from 'pino'

export const TS_PACKET_SIZE = 188
const FLUSH_THRESHOLD_BYTES = 256 * 1024
const FLUSH_INTERVAL_MS = 2_000
export const MAX_CONSECUTIVE_RECONNECT_RETRIES = 5
export const MAX_TOTAL_RECONNECTS = 30
export const SUSTAINED_STREAM_RESET_MS = 30_000
/** Periodic persistence interval for inline TS packet counters while recording. */
export const TS_STATS_CHECKPOINT_MS = 60_000
/** A clean EOF this close to the deadline is treated as the natural end of the broadcast. */
const EOF_END_GRACE_MS = 2_000
const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT'])

// ---------------------------------------------------------------------------
// Errors & disk checks
// ---------------------------------------------------------------------------

function extractErrnoCode(err: unknown): string | null {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string') return code
    const cause = (err as { cause?: unknown }).cause
    if (cause && typeof cause === 'object') {
      const nested = (cause as { code?: unknown }).code
      if (typeof nested === 'string') return nested
    }
  }
  return null
}

/** An OS-level write/sync/close failure on the recording file. Never retried. */
export class DiskWriteError extends Error {
  readonly code: string
  readonly isDiskFull: boolean

  constructor(cause: unknown) {
    const code = extractErrnoCode(cause) ?? 'EIO'
    super(`recording disk write failed (${code}): ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause
    })
    this.name = 'DiskWriteError'
    this.code = code
    this.isDiskFull = DISK_FULL_CODES.has(code)
  }

  /** `failureReason` / `warningReason` value for this error. */
  get reason(): 'disk_full' | 'disk_error' {
    return this.isDiskFull ? 'disk_full' : 'disk_error'
  }
}

export type DiskSpaceCheck =
  | { ok: true; freeBytes: number }
  | { ok: false; reason: 'disk_full' | 'disk_error'; freeBytes?: number }

/** Verify `dir`'s filesystem has at least `minFreeBytes` available (0 disables the threshold). */
export async function checkRecordingDiskSpace(dir: string, minFreeBytes: number): Promise<DiskSpaceCheck> {
  try {
    const st = await statfs(dir)
    const freeBytes = Number(st.bavail) * Number(st.bsize)
    if (minFreeBytes > 0 && freeBytes < minFreeBytes) return { ok: false, reason: 'disk_full', freeBytes }
    return { ok: true, freeBytes }
  } catch {
    return { ok: false, reason: 'disk_error' }
  }
}

/** Truncate `filePath` down to a whole number of 188-byte TS packets. Returns the aligned size. */
export async function alignTsFileToPacketBoundary(filePath: string): Promise<number> {
  const { size } = await stat(filePath)
  const aligned = size - (size % TS_PACKET_SIZE)
  if (aligned !== size) await truncate(filePath, aligned)
  return aligned
}

// ---------------------------------------------------------------------------
// Buffered writer
// ---------------------------------------------------------------------------

export type WriterFileHandle = Pick<FileHandle, 'write' | 'stat' | 'truncate' | 'datasync' | 'close'>

/**
 * Buffered, backpressure-aware append writer. Every write uses an explicit position so truncation
 * (packet alignment) never leaves a sparse gap. Any failure poisons the writer: buffered bytes are
 * discarded (never replayed on close) and every later call rethrows the original DiskWriteError.
 */
export class RecordingFileWriter {
  private pendingChunks: Uint8Array[] = []
  private pendingBytes = 0
  private lastFlushAt = Date.now()
  private poisonError: DiskWriteError | null = null
  private closed = false
  /** Inline H.222.0 diagnostics over every byte accepted by `write()` since open. */
  private readonly scanner = new TsPacketScanner()

  constructor(
    private readonly fh: WriterFileHandle,
    readonly filePath: string,
    /** Bytes durably handed to the OS (file end offset). */
    public size: number
  ) {}

  static async open(filePath: string, opts: { append: boolean }): Promise<RecordingFileWriter> {
    let fh: FileHandle
    try {
      fh = await open(filePath, opts.append ? 'a' : 'w')
    } catch (err) {
      throw new DiskWriteError(err)
    }
    try {
      const { size } = await fh.stat()
      return new RecordingFileWriter(fh, filePath, size)
    } catch (err) {
      await fh.close().catch(() => {})
      throw new DiskWriteError(err)
    }
  }

  get poisoned(): boolean {
    return this.poisonError !== null
  }

  private poison(err: unknown): DiskWriteError {
    this.poisonError = err instanceof DiskWriteError ? err : new DiskWriteError(err)
    this.pendingChunks = []
    this.pendingBytes = 0
    return this.poisonError
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.poisonError) throw this.poisonError
    if (this.closed) throw new DiskWriteError(Object.assign(new Error('write after close'), { code: 'EBADF' }))
    if (chunk.byteLength === 0) return
    this.scanner.feed(chunk)
    this.pendingChunks.push(chunk)
    this.pendingBytes += chunk.byteLength
    if (this.pendingBytes >= FLUSH_THRESHOLD_BYTES || Date.now() - this.lastFlushAt >= FLUSH_INTERVAL_MS) {
      await this.flush()
    }
  }

  async flush(): Promise<void> {
    if (this.poisonError) throw this.poisonError
    this.lastFlushAt = Date.now()
    if (this.pendingBytes === 0) return
    const chunks = this.pendingChunks
    const total = this.pendingBytes
    this.pendingChunks = []
    this.pendingBytes = 0
    const buf = chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks, total)
    try {
      let offset = 0
      while (offset < total) {
        const { bytesWritten } = await this.fh.write(buf, offset, total - offset, this.size)
        if (bytesWritten <= 0) {
          throw new DiskWriteError(Object.assign(new Error('zero-progress disk write'), { code: 'EIO' }))
        }
        offset += bytesWritten
        this.size += bytesWritten
      }
    } catch (err) {
      throw this.poison(err)
    }
  }

  /** Cumulative packet counters for the bytes written through this writer (not the pre-existing file). */
  getPacketStats(): TsPacketStats {
    return this.scanner.getStats()
  }

  /** Flush, then truncate the file to a 188-byte packet boundary (called before reconnect appends). */
  async flushAndAlign188(): Promise<number> {
    // The truncated partial packet is never inspected and a reconnect restarts every PID's CC.
    this.scanner.resetSync()
    await this.flush()
    try {
      const { size } = await this.fh.stat()
      const aligned = size - (size % TS_PACKET_SIZE)
      if (aligned !== size) await this.fh.truncate(aligned)
      this.size = aligned
      return aligned
    } catch (err) {
      throw this.poison(err)
    }
  }

  /** Flush + datasync + close. Always closes the handle; propagates the first failure. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    let closeErr: DiskWriteError | null = null
    try {
      if (!this.poisonError) {
        await this.flush()
        await this.fh.datasync()
      }
    } catch (err) {
      closeErr = err instanceof DiskWriteError ? err : new DiskWriteError(err)
    } finally {
      try {
        await this.fh.close()
      } catch (err) {
        closeErr ??= new DiskWriteError(err)
      }
    }
    if (closeErr) throw closeErr
  }
}

// ---------------------------------------------------------------------------
// Reconnect loop
// ---------------------------------------------------------------------------

export type RecordingStopMode = 'none' | 'user_stop' | 'server_suspend' | 'end_reached' | 'fatal_error'

/** Mutable recording state shared with the recording manager (it may extend `endAtMs` live). */
export type StreamLoopState = {
  scheduleId: string
  recordingId: string | null
  channelId: string
  abortController: AbortController
  endAtMs: number
  bytesWritten: number
  interruptedReason: string | null
  stopMode: RecordingStopMode
}

export type OpenRecordingStream = (
  channelId: string,
  signal: AbortSignal
) => Promise<{ stream: ReadableStream<Uint8Array>; cancel: () => Promise<void> }>

export type StreamLoopTuning = {
  backoffMs: (attempt: number) => number
  eofRetryDelayMs: number
  sustainedResetMs: number
  checkpointIntervalMs: number
}

export type StreamLoopOptions = Partial<StreamLoopTuning> & {
  /**
   * Invoked at most every `checkpointIntervalMs` (never concurrently) with the writer's cumulative
   * packet stats when they changed since the last checkpoint. Failures are logged, never fatal.
   * Any in-flight checkpoint settles before runRecordingStreamLoop resolves.
   */
  onStatsCheckpoint?: (stats: TsPacketStats) => Promise<void> | void
}

const DEFAULT_TUNING: StreamLoopTuning = {
  backoffMs: (attempt) => Math.min(5_000, 1_000 * 2 ** (attempt - 1)),
  eofRetryDelayMs: 1_000,
  sustainedResetMs: SUSTAINED_STREAM_RESET_MS,
  checkpointIntervalMs: TS_STATS_CHECKPOINT_MS
}

export function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function markDiskFailure(state: StreamLoopState, err: DiskWriteError): void {
  state.interruptedReason = err.reason
  state.stopMode = 'fatal_error'
}

/**
 * Pump the channel's live TS stream into `writer` until the deadline, abort, or a fatal error.
 * Never rejects: all failures are classified into `state.interruptedReason`. Always closes `writer`.
 */
export async function runRecordingStreamLoop(
  state: StreamLoopState,
  writer: RecordingFileWriter,
  openStream: OpenRecordingStream,
  log: Pick<Logger, 'warn' | 'error'>,
  options: StreamLoopOptions = {}
): Promise<void> {
  const tuning: StreamLoopTuning = { ...DEFAULT_TUNING, ...options }
  const checkpoint = createStatsCheckpointer(
    () => writer.getPacketStats(),
    options.onStatsCheckpoint,
    tuning.checkpointIntervalMs,
    (err) => log.warn({ scheduleId: state.scheduleId, err }, 'TS stats checkpoint failed')
  )
  const signal = state.abortController.signal
  let attempt = 0
  let totalReconnects = 0
  const budgetExceeded = () => attempt > MAX_CONSECUTIVE_RECONNECT_RETRIES || totalReconnects > MAX_TOTAL_RECONNECTS

  try {
    while (!signal.aborted && Date.now() < state.endAtMs) {
      if (state.bytesWritten > 0 && (attempt > 0 || totalReconnects > 0)) {
        state.bytesWritten = await writer.flushAndAlign188()
      }
      let opened: Awaited<ReturnType<OpenRecordingStream>> | null = null
      let hadError = false
      try {
        opened = await openStream(state.channelId, signal)
        const connStartedAt = Date.now()
        const reader = opened.stream.getReader()
        try {
          for (;;) {
            if (signal.aborted) break
            const { value, done } = await reader.read()
            if (done) break
            if (value && value.byteLength > 0) {
              await writer.write(value)
              state.bytesWritten += value.byteLength
              checkpoint.maybe()
              if (attempt > 0 && Date.now() - connStartedAt >= tuning.sustainedResetMs) attempt = 0
            }
          }
        } finally {
          await reader.cancel().catch(() => {})
        }
      } catch (err) {
        hadError = true
        // Disk errors win over a racing abort/endTimer so they are classified accurately.
        if (err instanceof DiskWriteError) {
          markDiskFailure(state, err)
          break
        }
        if (signal.aborted) break
        attempt += 1
        totalReconnects += 1
        log.warn(
          { scheduleId: state.scheduleId, recordingId: state.recordingId, attempt, totalReconnects, err },
          'recording TS stream interrupted; retrying'
        )
        if (budgetExceeded()) {
          state.interruptedReason ??= 'stream_failed'
          break
        }
        await sleepWithAbort(tuning.backoffMs(attempt), signal)
      } finally {
        if (opened) await opened.cancel().catch(() => {})
      }

      if (!hadError && !signal.aborted) {
        if (Date.now() + EOF_END_GRACE_MS >= state.endAtMs) break
        attempt += 1
        totalReconnects += 1
        if (budgetExceeded()) {
          state.interruptedReason ??= 'stream_ended_early'
          break
        }
        await sleepWithAbort(tuning.eofRetryDelayMs, signal)
      }
    }
  } catch (err) {
    if (err instanceof DiskWriteError) {
      markDiskFailure(state, err)
    } else {
      log.error({ scheduleId: state.scheduleId, err }, 'recording stream loop crashed')
      state.interruptedReason ??= 'recording_error'
    }
  } finally {
    state.abortController.abort()
    try {
      await writer.close()
    } catch (err) {
      if (err instanceof DiskWriteError) {
        state.interruptedReason = err.reason
      } else {
        log.warn({ scheduleId: state.scheduleId, err }, 'failed to close recording file writer')
      }
    }
    state.bytesWritten = writer.size
    // A late checkpoint must never land after the caller persists final / suspend stats.
    await checkpoint.settle()
  }
}

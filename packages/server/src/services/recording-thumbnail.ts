// Recording thumbnail pipeline: on-demand + post-recording + startup backfill
// JPEG extraction with single-flight dedupe, bounded priority queue, failure
// cooldown, atomic writes and shutdown-safe FFmpeg process management.

import { randomBytes } from 'node:crypto'
import { open, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { buildThumbnailArgs } from '@server/lib/ffmpeg'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { emitRecordingEvent } from '@server/routes/recordings'
import type { RecordingEvent } from '@server/schemas/recording.dto'

const thumbLogger = logger.child({ module: 'recording-thumbnail' })

const MAX_CONCURRENT_FFMPEG = 2
const MAX_PENDING_QUEUE = 16
const FFMPEG_TIMEOUT_MS = 15_000
const KILL_ESCALATION_MS = 1_000
const FAILURE_COOLDOWN_MS = 15 * 60 * 1000
/** Cap on how long stopThumbnailService waits for in-flight work (server hard timeout is 15s). */
const SHUTDOWN_WAIT_MS = 3_000
const STDERR_RING_LINES = 20
const RECORDING_EXT_RE = /\.(ts|mp4)$/i

// ---------------------------------------------------------------------------
// Types & injectable dependencies
// ---------------------------------------------------------------------------

export type ThumbnailPriority = 'interactive' | 'background'

export interface ThumbnailRecordingInput {
  id: string
  filePath: string | null
  durationSec: number | null
  status: string
  thumbnailUrl: string | null
}

export interface EnsureThumbnailOptions {
  priority?: ThumbnailPriority
  /** Emit `thumbnail-ready` SSE after persisting (default true). */
  emitEvent?: boolean
}

export interface ThumbnailProcess {
  readonly exited: Promise<number>
  readonly stderr: ReadableStream<Uint8Array> | null | undefined
  kill(signal?: NodeJS.Signals | number): void
}

type BackfillRow = ThumbnailRecordingInput

export interface ThumbnailDeps {
  spawn: (cmd: string[]) => ThumbnailProcess
  updateThumbnailUrl: (recordingId: string, thumbnailUrl: string) => Promise<number>
  listCompletedRecordings: () => Promise<BackfillRow[]>
  emit: (event: RecordingEvent) => void
  ffmpegTimeoutMs: number
}

const defaultDeps: ThumbnailDeps = {
  spawn: (cmd) => Bun.spawn(cmd, { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' }),
  updateThumbnailUrl: async (recordingId, thumbnailUrl) => {
    // updateMany never throws P2025 when the row was deleted concurrently.
    const res = await prisma.recording.updateMany({
      where: { id: recordingId, status: 'completed' },
      data: { thumbnailUrl }
    })
    return res.count
  },
  listCompletedRecordings: () =>
    prisma.recording.findMany({
      where: { status: 'completed', filePath: { not: null } },
      orderBy: { startedAt: 'desc' },
      select: { id: true, filePath: true, durationSec: true, status: true, thumbnailUrl: true }
    }),
  // Lazy wrapper: routes/recordings imports this module (import cycle).
  emit: (event) => emitRecordingEvent(event),
  ffmpegTimeoutMs: FFMPEG_TIMEOUT_MS
}

let deps: ThumbnailDeps = defaultDeps

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let stopped = false
let shutdownController = new AbortController()
const activeProcs = new Set<ThumbnailProcess>()
const activeTempFiles = new Set<string>()
const inFlight = new Map<string, Promise<string | null>>()
const failedCooldown = new Map<string, { until: number; size: number; mtimeMs: number }>()
let backfillPromise: Promise<void> | null = null

type Waiter = { priority: ThumbnailPriority; resolve: (release: (() => void) | null) => void }
let runningJobs = 0
const waitQueue: Waiter[] = []

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function canonicalThumbnailUrl(recordingId: string, versionMs?: number): string {
  return versionMs
    ? `/api/recordings/${recordingId}/thumbnail?v=${Math.floor(versionMs)}`
    : `/api/recordings/${recordingId}/thumbnail`
}

async function resolveContained(target: string): Promise<string | null> {
  try {
    const [realBase, realTarget] = await Promise.all([realpath(env.RECORDINGS_DIR), realpath(target)])
    const prefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`
    if (!realTarget.startsWith(prefix)) return null
    const info = await stat(realTarget)
    if (!info.isFile() || info.size <= 0) return null
    return realTarget
  } catch {
    return null
  }
}

/** True when `filePath` is a temp file owned by an in-flight thumbnail extraction. */
export function isActiveTempFile(filePath: string): boolean {
  return activeTempFiles.has(filePath)
}

/** Resolve a recording source file to its real path, only if it is a non-empty .ts/.mp4 inside RECORDINGS_DIR. */
export async function resolveSafeRecordingFilePath(filePath: string): Promise<string | null> {
  if (!RECORDING_EXT_RE.test(filePath)) return null
  return resolveContained(filePath)
}

/** Resolve `<recording>_thumb.jpg` to its real path, only if it exists, is non-empty and is inside RECORDINGS_DIR. */
export async function resolveSafeThumbnailPath(recordingFilePath: string): Promise<string | null> {
  if (!RECORDING_EXT_RE.test(recordingFilePath)) return null
  return resolveContained(recordingFilePath.replace(RECORDING_EXT_RE, '_thumb.jpg'))
}

// ---------------------------------------------------------------------------
// Concurrency: bounded priority semaphore
// ---------------------------------------------------------------------------

function makeRelease(): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    const next = waitQueue.shift()
    if (next) {
      // Hand the slot over directly; runningJobs stays the same.
      next.resolve(makeRelease())
    } else {
      runningJobs -= 1
    }
  }
}

function acquireSlot(priority: ThumbnailPriority): Promise<(() => void) | null> {
  if (stopped) return Promise.resolve(null)
  if (runningJobs < MAX_CONCURRENT_FFMPEG) {
    runningJobs += 1
    return Promise.resolve(makeRelease())
  }
  if (waitQueue.length >= MAX_PENDING_QUEUE) return Promise.resolve(null)
  return new Promise((resolve) => {
    const waiter: Waiter = { priority, resolve }
    if (priority === 'interactive') {
      const firstBackground = waitQueue.findIndex((w) => w.priority === 'background')
      if (firstBackground === -1) waitQueue.push(waiter)
      else waitQueue.splice(firstBackground, 0, waiter)
    } else {
      waitQueue.push(waiter)
    }
  })
}

function rejectAllWaiters(): void {
  for (const waiter of waitQueue.splice(0)) waiter.resolve(null)
}

// ---------------------------------------------------------------------------
// FFmpeg execution
// ---------------------------------------------------------------------------

interface AttemptResult {
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  stderr: string
}

async function drainStderr(stream: ReadableStream<Uint8Array> | null | undefined, ring: string[]): Promise<void> {
  if (!stream) return
  const decoder = new TextDecoder()
  let partial = ''
  const push = (line: string) => {
    if (line.length === 0) return
    ring.push(line)
    if (ring.length > STDERR_RING_LINES) ring.shift()
  }
  const reader = stream.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      partial += decoder.decode(value, { stream: true })
      const lines = partial.split(/\r?\n/)
      partial = lines.pop() ?? ''
      for (const line of lines) push(line)
    }
    partial += decoder.decode()
  } catch {
    // stream torn down on kill
  } finally {
    reader.releaseLock()
  }
  push(partial)
}

async function runFfmpegAttempt(args: string[], timeoutMs: number, signal: AbortSignal): Promise<AttemptResult> {
  let proc: ThumbnailProcess
  try {
    proc = deps.spawn(['ffmpeg', ...args])
  } catch (err) {
    return { exitCode: null, timedOut: false, aborted: false, stderr: String(err) }
  }
  activeProcs.add(proc)

  const ring: string[] = []
  // Continuous drain prevents the child blocking on a full stderr pipe.
  const drained = drainStderr(proc.stderr, ring)

  let timedOut = false
  let aborted = false
  let killTimer: ReturnType<typeof setTimeout> | null = null
  const terminate = () => {
    if (killTimer) return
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
    }, KILL_ESCALATION_MS)
    killTimer.unref?.()
  }
  const timer = setTimeout(() => {
    timedOut = true
    terminate()
  }, timeoutMs)
  timer.unref?.()
  const onAbort = () => {
    aborted = true
    terminate()
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })

  let exitCode: number | null = null
  try {
    exitCode = await proc.exited
    await Promise.race([drained, Bun.sleep(KILL_ESCALATION_MS)])
  } catch {
    exitCode = null
  } finally {
    clearTimeout(timer)
    if (killTimer) clearTimeout(killTimer)
    signal.removeEventListener('abort', onAbort)
    activeProcs.delete(proc)
  }
  return { exitCode, timedOut, aborted, stderr: ring.join('\n') }
}

async function isNonEmptyJpeg(filePath: string): Promise<boolean> {
  try {
    if ((await stat(filePath)).size <= 0) return false
    const fh = await open(filePath, 'r')
    try {
      const buf = Buffer.alloc(2)
      const { bytesRead } = await fh.read(buf, 0, 2, 0)
      return bytesRead === 2 && buf[0] === 0xff && buf[1] === 0xd8
    } finally {
      await fh.close()
    }
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/**
 * Ensure a JPEG thumbnail exists for a completed recording. Concurrent calls
 * for the same recording share one job. Resolves to the real thumbnail path,
 * or null on failure / cooldown / queue overflow / shutdown. Never rejects.
 */
export function ensureRecordingThumbnail(
  recording: ThumbnailRecordingInput,
  opts?: EnsureThumbnailOptions
): Promise<string | null> {
  if (stopped || !recording.filePath) return Promise.resolve(null)
  const existing = inFlight.get(recording.id)
  if (existing) return existing

  const job = extractThumbnail(recording, recording.filePath, opts)
    .catch((err) => {
      thumbLogger.warn({ recordingId: recording.id, err }, 'thumbnail extraction crashed')
      return null
    })
    .finally(() => {
      inFlight.delete(recording.id)
    })
  inFlight.set(recording.id, job)
  return job
}

async function extractThumbnail(
  recording: ThumbnailRecordingInput,
  filePath: string,
  opts: EnsureThumbnailOptions | undefined
): Promise<string | null> {
  const recordingId = recording.id
  const realSource = await resolveSafeRecordingFilePath(filePath)
  if (!realSource) return null

  const srcStat = await stat(realSource)
  const cooldown = failedCooldown.get(recordingId)
  if (cooldown) {
    if (cooldown.until > Date.now() && cooldown.size === srcStat.size && cooldown.mtimeMs === srcStat.mtimeMs) {
      return null
    }
    failedCooldown.delete(recordingId)
  }

  const release = await acquireSlot(opts?.priority ?? 'interactive')
  if (!release) {
    if (!stopped) thumbLogger.debug({ recordingId }, 'thumbnail queue full; skipping')
    return null
  }

  let success = false
  let lastFailure: (AttemptResult & { seekSec: number }) | null = null
  const finalThumbPath = realSource.replace(RECORDING_EXT_RE, '_thumb.jpg')
  try {
    const durationSec = recording.durationSec
    const primarySeek = durationSec && durationSec > 3 ? Math.min(60, Math.max(1, Math.floor(durationSec / 3))) : 0
    const seeks = primarySeek > 0 ? [primarySeek, 0] : [0]

    for (const seekSec of seeks) {
      if (stopped) break
      const nonce = randomBytes(6).toString('hex')
      const tmpThumbPath = realSource.replace(RECORDING_EXT_RE, `_thumb.${nonce}.tmp.jpg`)
      activeTempFiles.add(tmpThumbPath)
      try {
        const result = await runFfmpegAttempt(
          buildThumbnailArgs({ inputPath: realSource, outputPath: tmpThumbPath, seekSec }),
          deps.ffmpegTimeoutMs,
          shutdownController.signal
        )
        // Validate BEFORE rename: ffmpeg can exit 0 with zero frames when seeking past EOF.
        if (result.exitCode === 0 && !result.timedOut && !result.aborted && (await isNonEmptyJpeg(tmpThumbPath))) {
          await rename(tmpThumbPath, finalThumbPath)
          success = true
          break
        }
        lastFailure = { ...result, seekSec }
        if (seekSec > 0) {
          thumbLogger.debug(
            { recordingId, seekSec, exitCode: result.exitCode, timedOut: result.timedOut },
            'thumbnail attempt failed; retrying from start of file'
          )
        }
      } finally {
        if (!success) await rm(tmpThumbPath, { force: true }).catch(() => {})
        activeTempFiles.delete(tmpThumbPath)
      }
    }
  } finally {
    release()
  }

  if (!success) {
    if (lastFailure && !lastFailure.aborted && !stopped) {
      thumbLogger.warn(
        {
          recordingId,
          exitCode: lastFailure.exitCode,
          timedOut: lastFailure.timedOut,
          seekSec: lastFailure.seekSec,
          stderr: lastFailure.stderr
        },
        'thumbnail extraction failed'
      )
      failedCooldown.set(recordingId, {
        until: Date.now() + FAILURE_COOLDOWN_MS,
        size: srcStat.size,
        mtimeMs: srcStat.mtimeMs
      })
    }
    return null
  }

  const safeThumb = await resolveSafeThumbnailPath(realSource)
  if (!safeThumb) return null
  const thumbStat = await stat(safeThumb)
  const thumbUrl = canonicalThumbnailUrl(recordingId, thumbStat.mtimeMs)

  try {
    const updated = await deps.updateThumbnailUrl(recordingId, thumbUrl)
    if (updated > 0 && opts?.emitEvent !== false) {
      deps.emit({ type: 'thumbnail-ready', recordingId, thumbnailUrl: thumbUrl })
    }
  } catch (err) {
    thumbLogger.warn({ recordingId, err }, 'failed to persist thumbnailUrl')
  }

  thumbLogger.info({ recordingId, thumbPath: safeThumb }, 'thumbnail extracted')
  return safeThumb
}

// ---------------------------------------------------------------------------
// Startup backfill
// ---------------------------------------------------------------------------

export function startThumbnailBackfill(): Promise<void> {
  stopped = false
  if (shutdownController.signal.aborted) shutdownController = new AbortController()
  if (backfillPromise) return backfillPromise
  backfillPromise = runBackfill()
    .catch((err) => {
      thumbLogger.warn({ err }, 'thumbnail backfill failed')
    })
    .finally(() => {
      backfillPromise = null
    })
  return backfillPromise
}

async function runBackfill(): Promise<void> {
  // An unmounted / empty RECORDINGS_DIR must never cause destructive changes.
  try {
    const entries = await readdir(env.RECORDINGS_DIR)
    if (entries.length === 0) {
      thumbLogger.info({ dir: env.RECORDINGS_DIR }, 'RECORDINGS_DIR is empty; skipping thumbnail backfill')
      return
    }
  } catch (err) {
    thumbLogger.warn({ dir: env.RECORDINGS_DIR, err }, 'RECORDINGS_DIR unreadable; skipping thumbnail backfill')
    return
  }

  const rows = await deps.listCompletedRecordings()
  let repaired = 0
  let generated = 0
  const missingSources: string[] = []

  for (const row of rows) {
    if (stopped || shutdownController.signal.aborted) break
    if (!row.filePath) continue

    const existingThumb = await resolveSafeThumbnailPath(row.filePath)
    if (existingThumb) {
      if (!row.thumbnailUrl?.startsWith(canonicalThumbnailUrl(row.id))) {
        try {
          const thumbStat = await stat(existingThumb)
          const thumbUrl = canonicalThumbnailUrl(row.id, thumbStat.mtimeMs)
          const updated = await deps.updateThumbnailUrl(row.id, thumbUrl)
          if (updated > 0) {
            deps.emit({ type: 'thumbnail-ready', recordingId: row.id, thumbnailUrl: thumbUrl })
            repaired += 1
          }
        } catch (err) {
          thumbLogger.warn({ recordingId: row.id, err }, 'failed to repair thumbnailUrl')
        }
      }
      continue
    }

    // Do not clear thumbnailUrl here: storage may be partially unmounted and
    // GET /:id/thumbnail already 404s for missing files.
    if (!(await resolveSafeRecordingFilePath(row.filePath))) {
      missingSources.push(row.id)
      continue
    }

    if (await ensureRecordingThumbnail(row, { priority: 'background' })) generated += 1
  }

  if (missingSources.length > 0) {
    thumbLogger.info(
      { count: missingSources.length, sample: missingSources.slice(0, 5) },
      'thumbnail backfill skipped recordings with missing source files'
    )
  }
  thumbLogger.info({ total: rows.length, repaired, generated }, 'thumbnail backfill finished')
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/** Block new FFmpeg spawns immediately (call before stopping active recordings). */
export function markThumbnailServiceStopping(): void {
  stopped = true
  shutdownController.abort()
  rejectAllWaiters()
}

export async function stopThumbnailService(): Promise<void> {
  markThumbnailServiceStopping()
  // The abort listener in runFfmpegAttempt already sends SIGTERM -> SIGKILL;
  // signal directly too in case a process was spawned before the listener attached.
  for (const proc of activeProcs) {
    try {
      proc.kill('SIGTERM')
    } catch {
      // already exited
    }
  }
  const escalate = setTimeout(() => {
    for (const proc of activeProcs) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // already exited
      }
    }
  }, KILL_ESCALATION_MS)
  escalate.unref?.()

  const pending: Promise<unknown>[] = [...inFlight.values()]
  if (backfillPromise) pending.push(backfillPromise)
  await Promise.race([Promise.allSettled(pending), Bun.sleep(SHUTDOWN_WAIT_MS)])
  clearTimeout(escalate)

  await Promise.allSettled([...activeTempFiles].map((p) => rm(p, { force: true })))
  activeTempFiles.clear()
}

// ---------------------------------------------------------------------------
// Test hooks
// ---------------------------------------------------------------------------

export function _setThumbnailDepsForTests(overrides: Partial<ThumbnailDeps> | null): void {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps
}

export function _resetThumbnailServiceForTests(): void {
  rejectAllWaiters()
  stopped = false
  shutdownController = new AbortController()
  activeProcs.clear()
  activeTempFiles.clear()
  inFlight.clear()
  failedCooldown.clear()
  backfillPromise = null
  runningJobs = 0
  deps = defaultDeps
}

export function _thumbnailServiceStateForTests(): { cooldownIds: string[]; running: number; queued: number } {
  return { cooldownIds: [...failedCooldown.keys()], running: runningJobs, queued: waitQueue.length }
}

// Recording thumbnail pipeline: on-demand + post-recording + startup backfill
// JPEG extraction with single-flight dedupe, bounded priority queue (recording-thumbnail-queue),
// failure cooldown, per-recording cancellation, atomic writes and shutdown-safe process management.

import { randomBytes } from 'node:crypto'
import { readdir, rename, rm, stat } from 'node:fs/promises'
import { env } from '@server/lib/config'
import { buildThumbnailArgs } from '@server/lib/ffmpeg'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPath, resolveSafeThumbnailPath } from '@server/lib/recording-files'
import type { RecordingEvent } from '@server/schemas/recording.dto'
import { emitRecordingEvent } from '@server/services/recording-events'
import {
  _resetThumbnailQueueForTests,
  type AttemptResult,
  acquireSlot,
  isNonEmptyJpeg,
  isThumbnailQueueStopped,
  removeAllTempFiles,
  runFfmpegAttempt,
  setThumbnailQueueStopped,
  type ThumbnailPriority,
  type ThumbnailProcess,
  terminateAllProcesses,
  thumbnailQueueState,
  trackTempFile,
  untrackTempFile
} from '@server/services/recording-thumbnail-queue'

export {
  isActiveTempFile,
  type ThumbnailPriority,
  type ThumbnailProcess
} from '@server/services/recording-thumbnail-queue'
export { resolveSafeThumbnailPath }

const thumbLogger = logger.child({ module: 'recording-thumbnail' })

const FFMPEG_TIMEOUT_MS = 15_000
const FAILURE_COOLDOWN_MS = 15 * 60 * 1000
/** Cap on how long stopThumbnailService waits for in-flight work (server hard timeout is 15s). */
const SHUTDOWN_WAIT_MS = 3_000
/** After cancelRecordingThumbnail, refuse new jobs for this recording for a while (deletion race). */
const CANCEL_TOMBSTONE_MS = 60_000

// ---------------------------------------------------------------------------
// Types & injectable dependencies
// ---------------------------------------------------------------------------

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
  emit: (event) => emitRecordingEvent(event),
  ffmpegTimeoutMs: FFMPEG_TIMEOUT_MS
}

let deps: ThumbnailDeps = defaultDeps

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let shutdownController = new AbortController()
const inFlight = new Map<string, Promise<string | null>>()
const jobControllers = new Map<string, AbortController>()
const cancelledUntil = new Map<string, number>()
const failedCooldown = new Map<string, { until: number; size: number; mtimeMs: number }>()
let backfillPromise: Promise<void> | null = null

export function canonicalThumbnailUrl(recordingId: string, versionMs?: number): string {
  return versionMs
    ? `/api/recordings/${recordingId}/thumbnail?v=${Math.floor(versionMs)}`
    : `/api/recordings/${recordingId}/thumbnail`
}

/** Resolve a recording source file to its real path, only if it is a non-empty .ts/.mp4/.mkv inside RECORDINGS_DIR. */
export function resolveSafeRecordingFilePath(filePath: string): Promise<string | null> {
  return resolveSafeRecordingPath(filePath, { allowedExts: RECORDING_MEDIA_EXT_RE, requireNonEmpty: true })
}

function isTombstoned(recordingId: string): boolean {
  const until = cancelledUntil.get(recordingId)
  if (until === undefined) return false
  if (until > Date.now()) return true
  cancelledUntil.delete(recordingId)
  return false
}

/**
 * Abort any in-flight extraction for `recordingId` (kills FFmpeg), wait for its temp-file cleanup,
 * and refuse new jobs for this recording briefly so a deleted recording's `_thumb.jpg` is never recreated.
 */
export async function cancelRecordingThumbnail(recordingId: string): Promise<void> {
  cancelledUntil.set(recordingId, Date.now() + CANCEL_TOMBSTONE_MS)
  jobControllers.get(recordingId)?.abort()
  const job = inFlight.get(recordingId)
  if (job) await job
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/**
 * Ensure a JPEG thumbnail exists for a completed recording. Concurrent calls
 * for the same recording share one job. Resolves to the real thumbnail path,
 * or null on failure / cooldown / queue overflow / cancellation / shutdown. Never rejects.
 */
export function ensureRecordingThumbnail(
  recording: ThumbnailRecordingInput,
  opts?: EnsureThumbnailOptions
): Promise<string | null> {
  if (isThumbnailQueueStopped() || !recording.filePath || isTombstoned(recording.id)) return Promise.resolve(null)
  const existing = inFlight.get(recording.id)
  if (existing) return existing

  const controller = new AbortController()
  jobControllers.set(recording.id, controller)
  const job = extractThumbnail(recording, recording.filePath, controller.signal, opts)
    .catch((err) => {
      thumbLogger.warn({ recordingId: recording.id, err }, 'thumbnail extraction crashed')
      return null
    })
    .finally(() => {
      inFlight.delete(recording.id)
      if (jobControllers.get(recording.id) === controller) jobControllers.delete(recording.id)
    })
  inFlight.set(recording.id, job)
  return job
}

async function extractThumbnail(
  recording: ThumbnailRecordingInput,
  filePath: string,
  cancelSignal: AbortSignal,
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
    if (!isThumbnailQueueStopped()) thumbLogger.debug({ recordingId }, 'thumbnail queue full; skipping')
    return null
  }

  const signal = AbortSignal.any([shutdownController.signal, cancelSignal])
  let success = false
  let lastFailure: (AttemptResult & { seekSec: number }) | null = null
  const finalThumbPath = realSource.replace(RECORDING_MEDIA_EXT_RE, '_thumb.jpg')
  try {
    const durationSec = recording.durationSec
    const primarySeek = durationSec && durationSec > 3 ? Math.min(60, Math.max(1, Math.floor(durationSec / 3))) : 0
    const seeks = primarySeek > 0 ? [primarySeek, 0] : [0]

    for (const seekSec of seeks) {
      if (isThumbnailQueueStopped() || signal.aborted) break
      const nonce = randomBytes(6).toString('hex')
      const tmpThumbPath = realSource.replace(RECORDING_MEDIA_EXT_RE, `_thumb.${nonce}.tmp.jpg`)
      trackTempFile(tmpThumbPath)
      try {
        const result = await runFfmpegAttempt(
          deps.spawn,
          buildThumbnailArgs({ inputPath: realSource, outputPath: tmpThumbPath, seekSec }),
          deps.ffmpegTimeoutMs,
          signal
        )
        // Validate BEFORE rename: ffmpeg can exit 0 with zero frames when seeking past EOF.
        const ok = result.exitCode === 0 && !result.timedOut && !result.aborted
        if (ok && !signal.aborted && (await isNonEmptyJpeg(tmpThumbPath)) && !signal.aborted) {
          await rename(tmpThumbPath, finalThumbPath)
          success = true
          break
        }
        lastFailure = { ...result, aborted: result.aborted || signal.aborted, seekSec }
        if (seekSec > 0) thumbLogger.debug({ recordingId, seekSec, exitCode: result.exitCode }, 'thumbnail retry at 0s')
      } finally {
        if (!success) await rm(tmpThumbPath, { force: true }).catch(() => {})
        untrackTempFile(tmpThumbPath)
      }
    }
  } finally {
    release()
  }

  if (!success) {
    if (lastFailure && !lastFailure.aborted && !isThumbnailQueueStopped()) {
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
  if (cancelSignal.aborted) return safeThumb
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
  setThumbnailQueueStopped(false)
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

async function repairThumbnailUrl(row: BackfillRow, existingThumb: string): Promise<boolean> {
  if (row.thumbnailUrl?.startsWith(canonicalThumbnailUrl(row.id))) return false
  try {
    const thumbStat = await stat(existingThumb)
    const thumbUrl = canonicalThumbnailUrl(row.id, thumbStat.mtimeMs)
    const updated = await deps.updateThumbnailUrl(row.id, thumbUrl)
    if (updated > 0) {
      deps.emit({ type: 'thumbnail-ready', recordingId: row.id, thumbnailUrl: thumbUrl })
      return true
    }
  } catch (err) {
    thumbLogger.warn({ recordingId: row.id, err }, 'failed to repair thumbnailUrl')
  }
  return false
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
    if (isThumbnailQueueStopped() || shutdownController.signal.aborted) break
    if (!row.filePath) continue

    const existingThumb = await resolveSafeThumbnailPath(row.filePath)
    if (existingThumb) {
      if (await repairThumbnailUrl(row, existingThumb)) repaired += 1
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
  setThumbnailQueueStopped(true)
  shutdownController.abort()
}

export async function stopThumbnailService(): Promise<void> {
  markThumbnailServiceStopping()
  // Signal directly too in case a process was spawned before its abort listener attached.
  const escalate = terminateAllProcesses()

  const pending: Promise<unknown>[] = [...inFlight.values()]
  if (backfillPromise) pending.push(backfillPromise)
  await Promise.race([Promise.allSettled(pending), Bun.sleep(SHUTDOWN_WAIT_MS)])
  clearTimeout(escalate)

  await removeAllTempFiles()
}

// ---------------------------------------------------------------------------
// Test hooks
// ---------------------------------------------------------------------------

export function _setThumbnailDepsForTests(overrides: Partial<ThumbnailDeps> | null): void {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps
}

export function _resetThumbnailServiceForTests(): void {
  _resetThumbnailQueueForTests()
  shutdownController = new AbortController()
  inFlight.clear()
  jobControllers.clear()
  cancelledUntil.clear()
  failedCooldown.clear()
  backfillPromise = null
  deps = defaultDeps
}

export function _thumbnailServiceStateForTests(): { cooldownIds: string[]; running: number; queued: number } {
  return { cooldownIds: [...failedCooldown.keys()], ...thumbnailQueueState() }
}

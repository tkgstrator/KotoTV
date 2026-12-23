// Leader-scoped post-recording encode queue (Feature 7).
//  * Single-flight drain with a dirty-rerun flag; concurrency slots are reserved synchronously
//    (`reservedSlots`) before the first await so overlapping drains can never over-claim.
//  * `idle` jobs only start while the server is idle and are preempted (requeued as `pending`)
//    the moment live / recording / VOD / chase / benchmark activity starts.
//  * Recording deletion tombstones the recording, cancels pending rows and aborts + awaits
//    running jobs before it touches any file.
//  * Original files queued for deletion after a swap are durable (`pendingOriginalDeletePaths`)
//    and flushed only when no stream lease references the recording (or on boot recovery).

import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { ENCODE_TEMP_OUTPUT_RE } from '@server/lib/ffmpeg-encode'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPath } from '@server/lib/recording-files'
import { isBenchmarkBusy } from '@server/services/encode-benchmark'
import { registerEncodeHooks } from '@server/services/encode-hooks'
import { sweepPendingOriginalDeletes } from '@server/services/encode-pending-deletes'
import { type AbortReason, type RunningEntry, runEncodeJob } from '@server/services/encode-runner'
import { emitRecordingEvent } from '@server/services/recording-events'
import { getLeaderGeneration, isLeaderLockHeld, registerLeaderStopHook } from '@server/services/recording-lock'
import { activeRecordingCount } from '@server/services/recording-manager'
import { ensureServerSettingsLoaded, getEncodeConcurrency } from '@server/services/server-settings'
import { streamHooks } from '@server/services/stream-hooks'

const queueLogger = logger.child({ module: 'encode-queue' })
const TOMBSTONE_MS = 60_000
const CLAIM_BATCH = 8

const runningJobs = new Map<string, RunningEntry>()
const cancelledRecordings = new Map<string, number>()
/** Recordings whose durable pending deletes are waiting for their stream leases to drain. */
const pendingFlush = new Set<string>()
let reservedSlots = 0
let drainPromise: Promise<void> | null = null
let drainDirty = false
let stopped = true
let idleTimer: ReturnType<typeof setInterval> | null = null
let unbinds: Array<() => void> = []

/** No live / recording / VOD / chase transcode / benchmark activity. Always call streamHooks.x(). */
export function isServerIdle(): boolean {
  return (
    activeRecordingCount() === 0 &&
    streamHooks.activeLiveCount() === 0 &&
    streamHooks.activeVodTranscodeCount() === 0 &&
    !isBenchmarkBusy()
  )
}

export function isRecordingEncodeTombstoned(recordingId: string): boolean {
  const until = cancelledRecordings.get(recordingId)
  if (until === undefined) return false
  if (until > Date.now()) return true
  cancelledRecordings.delete(recordingId)
  return false
}

/** First reason wins, except an explicit `cancelled` always upgrades a preempt / shutdown. */
function abortEntry(entry: RunningEntry, reason: AbortReason): void {
  if (reason === 'cancelled' || entry.abortReason === null) entry.abortReason = reason
  entry.controller.abort()
}

// ---------------------------------------------------------------------------
// Durable original deletion (lease-safe)
// ---------------------------------------------------------------------------

/**
 * Under the per-recording admission barrier: when no lease references the recording, wipe its
 * stale VOD/chase caches and unlink queued originals. Otherwise keep them durably queued until
 * the leases drain. Never rejects.
 */
export async function flushPendingOriginalDeletes(recordingId: string): Promise<boolean> {
  try {
    let resolved = false
    const flushed = await streamHooks.invalidateRecordingCacheIfIdle(recordingId, async () => {
      resolved = await sweepPendingOriginalDeletes(recordingId)
    })
    // Entries kept after a transient FS error stay durable AND scheduled for the next tick.
    const done = flushed && resolved
    if (done) pendingFlush.delete(recordingId)
    else pendingFlush.add(recordingId)
    return done
  } catch (err) {
    pendingFlush.add(recordingId)
    queueLogger.warn({ err, recordingId }, 'pending original delete flush failed')
    return false
  }
}

// ---------------------------------------------------------------------------
// Drain
// ---------------------------------------------------------------------------

const runnerDeps = { isTombstoned: isRecordingEncodeTombstoned, afterSwap: flushPendingOriginalDeletes }

function startEntry(job: { id: string; recordingId: string; timing: 'immediate' | 'idle' }, gen: number): void {
  const entry: RunningEntry = {
    jobId: job.id,
    recordingId: job.recordingId,
    timing: job.timing,
    claimGen: gen,
    controller: new AbortController(),
    abortReason: null,
    promise: Promise.resolve()
  }
  runningJobs.set(job.id, entry)
  entry.promise = runEncodeJob(entry, runnerDeps).finally(() => {
    runningJobs.delete(job.id)
    if (!stopped) void kickDrain()
  })
}

/** Room for the claim whose slot is already counted in `reservedSlots`; the limit is live. */
const hasClaimCapacity = () => runningJobs.size + reservedSlots <= getEncodeConcurrency()

/** Hand a claimed row back to `pending`, only while still `running` so an explicit cancel wins. */
const requeueClaimed = (id: string) =>
  prisma.encodeJob.updateMany({
    where: { id, status: 'running' },
    data: { status: 'pending', progress: 0, startedAt: null }
  })

/** Claim + start one pending job. Returns false when nothing (eligible) is pending or room is gone. */
async function claimNext(gen: number): Promise<boolean> {
  const allowIdle = isServerIdle()
  const busyRecordings = [...runningJobs.values()].map((e) => e.recordingId)
  const excluded = [...busyRecordings, ...[...cancelledRecordings.keys()].filter(isRecordingEncodeTombstoned)]
  const candidates = await prisma.encodeJob.findMany({
    where: {
      status: 'pending',
      ...(excluded.length > 0 ? { recordingId: { notIn: excluded } } : {}),
      ...(allowIdle ? {} : { timing: 'immediate' })
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: CLAIM_BATCH,
    select: { id: true, recordingId: true, timing: true }
  })
  for (const job of candidates) {
    if (stopped || getLeaderGeneration() !== gen || !isLeaderLockHeld()) return false
    if (isRecordingEncodeTombstoned(job.recordingId)) continue
    if (job.timing === 'idle' && !isServerIdle()) continue
    // The limit may have been lowered while an earlier await was pending: stop draining.
    if (!hasClaimCapacity()) return false
    const res = await prisma.encodeJob.updateMany({
      where: { id: job.id, status: 'pending' },
      data: { status: 'running', startedAt: new Date(), progress: 0, errorReason: null }
    })
    if (res.count === 0) continue
    // Fencing after the claim: a lost leadership leaves the row `running` for boot recovery.
    if (getLeaderGeneration() !== gen || !isLeaderLockHeld()) return false
    if (stopped || isRecordingEncodeTombstoned(job.recordingId)) {
      await prisma.encodeJob.updateMany({
        where: { id: job.id, status: 'running' },
        data: stopped
          ? { status: 'pending', startedAt: null }
          : { status: 'cancelled', errorReason: 'recording_deleted', completedAt: new Date() }
      })
      return false
    }
    // The server may have turned busy during the awaited claim (its activity notification saw no
    // running entry to preempt): hand an idle job straight back instead of starting it.
    if (job.timing === 'idle' && !isServerIdle()) {
      await requeueClaimed(job.id)
      continue
    }
    // setEncodeConcurrency() may have lowered the limit during the awaited claim: give it back.
    if (!hasClaimCapacity()) {
      await requeueClaimed(job.id)
      return false
    }
    // No await between the re-checks and registration: later activity / limit changes see the entry.
    startEntry(job, gen)
    return true
  }
  return false
}

async function drainOnce(): Promise<void> {
  if (stopped || !isLeaderLockHeld()) return
  await ensureServerSettingsLoaded().catch((err) => {
    queueLogger.warn({ err }, 'failed to load server settings; using env fallback')
  })
  // The limit is re-read every iteration: lowering it never aborts running jobs, it only stops
  // new claims until enough of them finish; raising it fills the new slots on the next drain.
  while (!stopped && isLeaderLockHeld() && runningJobs.size + reservedSlots < getEncodeConcurrency()) {
    // Reserve synchronously BEFORE the first await so concurrent callers see the slot as taken.
    reservedSlots += 1
    const gen = getLeaderGeneration()
    let claimed = false
    try {
      claimed = await claimNext(gen)
    } finally {
      reservedSlots -= 1
    }
    if (!claimed) return
  }
}

/** Single-flight drain: concurrent kicks mark the drain dirty and share the running pass. */
export function kickDrain(): Promise<void> {
  if (drainPromise) {
    drainDirty = true
    return drainPromise
  }
  drainPromise = (async () => {
    try {
      do {
        drainDirty = false
        await drainOnce()
      } while (drainDirty && !stopped)
    } catch (err) {
      queueLogger.error({ err }, 'encode queue drain failed')
    } finally {
      drainPromise = null
    }
  })()
  return drainPromise
}

/** Kick a drain without awaiting it (e.g. after the concurrency limit was raised). */
export function triggerEncodeDrain(): void {
  if (!stopped) void kickDrain()
}

/** Number of encode jobs currently running in this process. */
export function activeEncodeJobCount(): number {
  return runningJobs.size
}

function onActivityChanged(): void {
  if (stopped) return
  if (!isServerIdle()) {
    for (const entry of runningJobs.values()) {
      if (entry.timing === 'idle') {
        queueLogger.info({ jobId: entry.jobId }, 'preempting idle encode job (server busy)')
        abortEntry(entry, 'preempted')
      }
    }
  }
  void kickDrain()
}

function tick(): void {
  onActivityChanged()
  for (const recordingId of pendingFlush) {
    if (!streamHooks.hasActiveRecordingLeases(recordingId)) void flushPendingOriginalDeletes(recordingId)
  }
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

/** Tombstone `recordingId`, cancel its pending jobs and abort + await its running job. */
export async function cancelEncodeJobsForRecording(recordingId: string): Promise<void> {
  cancelledRecordings.set(recordingId, Date.now() + TOMBSTONE_MS)
  const res = await prisma.encodeJob.updateMany({
    where: { recordingId, status: 'pending' },
    data: { status: 'cancelled', errorReason: 'recording_deleted', completedAt: new Date() }
  })
  if (res.count > 0) queueLogger.info({ recordingId, count: res.count }, 'cancelled pending encode jobs')
  const awaitRunning = () =>
    Promise.all(
      [...runningJobs.values()]
        .filter((e) => e.recordingId === recordingId)
        .map((e) => {
          abortEntry(e, 'cancelled')
          return e.promise
        })
    )
  await awaitRunning()
  // A claim that was in flight when the tombstone was set may start right after; settle it too.
  if (drainPromise) await drainPromise
  await awaitRunning()
  // A job preempted back to `pending` just before the abort landed is cancelled as well.
  await prisma.encodeJob.updateMany({
    where: { recordingId, status: 'pending' },
    data: { status: 'cancelled', errorReason: 'recording_deleted', completedAt: new Date() }
  })
}

/** Abort one running job (DELETE /api/encode-jobs/:id). Returns false when it is not running here. */
export async function cancelRunningEncodeJob(jobId: string): Promise<boolean> {
  const entry = runningJobs.get(jobId)
  if (!entry) return false
  abortEntry(entry, 'cancelled')
  await entry.promise
  return true
}

// ---------------------------------------------------------------------------
// Boot recovery & lifecycle
// ---------------------------------------------------------------------------

/** Leader-only boot recovery: requeue interrupted jobs, sweep durable deletes and stray temp outputs. */
export async function recoverEncodeJobs(): Promise<void> {
  if (!isLeaderLockHeld()) return
  const running = await prisma.encodeJob.findMany({
    where: { status: 'running' },
    select: {
      id: true,
      recordingId: true,
      tempOutputPath: true,
      recording: { select: { status: true, filePath: true } }
    }
  })
  for (const job of running) {
    if (runningJobs.has(job.id)) continue
    if (job.tempOutputPath) {
      const safeTmp = await resolveSafeRecordingPath(job.tempOutputPath, { allowedExts: ENCODE_TEMP_OUTPUT_RE })
      if (safeTmp) await rm(safeTmp, { force: true }).catch(() => {})
    }
    const src = job.recording.filePath
    const ok =
      job.recording.status === 'completed' &&
      !!src &&
      (await resolveSafeRecordingPath(src, { allowedExts: RECORDING_MEDIA_EXT_RE, requireNonEmpty: true })) !== null
    await prisma.encodeJob.updateMany({
      where: { id: job.id, status: 'running' },
      data: ok
        ? { status: 'pending', progress: 0, tempOutputPath: null, startedAt: null }
        : { status: 'failed', errorReason: 'source_missing', tempOutputPath: null, completedAt: new Date() }
    })
    emitRecordingEvent({
      type: 'encode-job-updated',
      jobId: job.id,
      recordingId: job.recordingId,
      status: ok ? 'pending' : 'failed',
      progress: 0
    })
  }
  if (running.length > 0) queueLogger.info({ count: running.length }, 'recovered interrupted encode jobs')

  const withDeletes = await prisma.encodeJob.findMany({
    where: { pendingOriginalDeletePaths: { isEmpty: false } },
    distinct: ['recordingId'],
    select: { recordingId: true }
  })
  for (const { recordingId } of withDeletes) await flushPendingOriginalDeletes(recordingId)

  if (runningJobs.size > 0) return
  const entries = await readdir(env.RECORDINGS_DIR).catch(() => [] as string[])
  for (const name of entries) {
    if (!ENCODE_TEMP_OUTPUT_RE.test(name)) continue
    await rm(path.join(env.RECORDINGS_DIR, name), { force: true }).catch(() => {})
    queueLogger.info({ name }, 'removed stray encode temp output')
  }
}

/** Bind encode hooks, the lease-drain listener and the idle poll, then drain pending jobs. */
export function startEncodeQueue(): void {
  if (!stopped) return
  stopped = false
  unbinds = [
    registerEncodeHooks({
      notifyJobEnqueued: () => void kickDrain(),
      cancelForRecording: cancelEncodeJobsForRecording,
      notifyActivityChanged: onActivityChanged
    }),
    streamHooks.onRecordingLeasesDrained((recordingId) => {
      if (pendingFlush.has(recordingId)) void flushPendingOriginalDeletes(recordingId)
    }),
    registerLeaderStopHook(stopEncodeQueue)
  ]
  idleTimer = setInterval(tick, env.ENCODE_IDLE_POLL_MS)
  idleTimer.unref?.()
  void kickDrain()
}

/** Stop admissions, abort running jobs (requeued as `pending` while still leader) and await them. */
export async function stopEncodeQueue(): Promise<void> {
  if (stopped && runningJobs.size === 0) return
  stopped = true
  if (idleTimer) clearInterval(idleTimer)
  idleTimer = null
  for (const unbind of unbinds) unbind()
  unbinds = []
  if (drainPromise) await drainPromise
  const entries = [...runningJobs.values()]
  for (const entry of entries) abortEntry(entry, 'shutdown')
  await Promise.allSettled(entries.map((e) => e.promise))
}

export function _encodeQueueStateForTests() {
  return { running: [...runningJobs.keys()], reservedSlots, pendingFlush: [...pendingFlush], stopped }
}

export async function _resetEncodeQueueForTests(): Promise<void> {
  await stopEncodeQueue()
  cancelledRecordings.clear()
  pendingFlush.clear()
  drainDirty = false
}

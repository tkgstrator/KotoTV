// Per-recording session internals: ActiveRecording state, Recording row prep (disk check before tuner
// open), mirakc -> file streaming with TS stats checkpoints, the end timer, and atomic DB finalisation
// (partial preservation, failure handling, auto-encode enqueue, webhooks, retention trigger).

import { mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { deriveFinalRecordingPath } from '@server/lib/recording-files'
import { createAutoEncodeJobInTx } from '@server/services/encode-auto-enqueue'
import { notifyEncodeJobEnqueued } from '@server/services/encode-hooks'
import { mirakcClient } from '@server/services/mirakc-client'
import { enforceKeepLatestN } from '@server/services/recording-deletion'
import { emitRecordingEvent } from '@server/services/recording-events'
import { isLeaderLockHeld } from '@server/services/recording-lock'
import { ensureRecordingThumbnail } from '@server/services/recording-thumbnail'
import type { SchedulableRecord, TsPacketStats } from '@server/services/recording-types'
import {
  alignTsFileToPacketBoundary,
  checkRecordingDiskSpace,
  DiskWriteError,
  type OpenRecordingStream,
  RecordingFileWriter,
  runRecordingStreamLoop,
  type StreamLoopState
} from '@server/services/recording-writer'
import { addTsStats, ZERO_TS_STATS } from '@server/services/ts-packet-scanner'
import { emitWebhook } from '@server/services/webhook-bus'

/** Hard cap on a single recording's length, measured from its actual start. */
const MAX_RECORDING_DURATION_MS = 24 * 60 * 60 * 1000
const RECORDING_PRIORITY = 10
/** Interruption reasons that are surfaced as the schedule's failureReason even when salvaged. */
const FAULT_REASONS = new Set(['disk_full', 'disk_error', 'stream_failed', 'stream_ended_early', 'recording_error'])

const rmgrLogger = logger.child({ module: 'recording-manager' })

/** Clamp a recording deadline to the 24h hard cap measured from its actual start. */
export function clampRecordingEndAt(startedAt: Date, nextEndAt: Date): Date {
  return new Date(Math.min(nextEndAt.getTime(), startedAt.getTime() + MAX_RECORDING_DURATION_MS))
}

export type ActiveRecording = StreamLoopState & {
  phase: 'starting' | 'streaming' | 'stopping' | 'finalising'
  ruleId: string | null
  title: string
  endTimer: ReturnType<typeof setTimeout> | null
  startedAt: Date
  tmpPath: string | null
  finalPath: string | null
  /** Resolves when setup + the download loop exit. Never rejects. */
  streamDone: Promise<void>
  /** Serializes stop / finalise for this schedule. */
  lifecycleChain: Promise<void>
  finalisePromise: Promise<void> | null
  startedLate: boolean
  resumedFromCrash: boolean
  /** The Recording row was already completed when (re)claimed: nothing to finalise. */
  alreadyCompleted: boolean
  /** TS counters persisted before this session's writer opened (non-zero only on crash resume). */
  baseTsStats: TsPacketStats
  sessionTsStats: () => TsPacketStats
}

export type ResumeInfo = { recordingId: string; tmpPath: string | null }

export function buildSafeFilename(startedAt: Date, scheduleId: string, title: string): string {
  const timestamp = startedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const cleaned = title
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control characters for safe filenames
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/\\:*?"<>|]/g, '_')
    .trim()
  let truncated = ''
  let bytes = 0
  for (const ch of cleaned || 'recording') {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > 160) break
    truncated += ch
    bytes += chBytes
  }
  return `${timestamp}_${scheduleId.slice(0, 8)}_${truncated}`
}

export function createActive(
  sched: Omit<SchedulableRecord, 'encodeProfileId'>,
  opts: { startedAt: Date; startedLate: boolean; resumedFromCrash: boolean; recordingId: string | null }
): ActiveRecording {
  return {
    phase: 'starting',
    scheduleId: sched.id,
    recordingId: opts.recordingId,
    channelId: sched.channelId,
    ruleId: sched.ruleId,
    title: sched.title,
    abortController: new AbortController(),
    endTimer: null,
    endAtMs: clampRecordingEndAt(opts.startedAt, sched.endAt).getTime(),
    startedAt: opts.startedAt,
    tmpPath: null,
    finalPath: null,
    streamDone: Promise.resolve(),
    lifecycleChain: Promise.resolve(),
    finalisePromise: null,
    stopMode: 'none',
    interruptedReason: null,
    startedLate: opts.startedLate,
    resumedFromCrash: opts.resumedFromCrash,
    alreadyCompleted: false,
    bytesWritten: 0,
    baseTsStats: ZERO_TS_STATS,
    sessionTsStats: () => ZERO_TS_STATS
  }
}

/** Cumulative (base + this session) TS counters, clamped to INT32_MAX. */
export function totalTsStats(active: ActiveRecording): TsPacketStats {
  return addTsStats(active.baseTsStats, active.sessionTsStats())
}

/** Persist cumulative TS counters while the row is still `recording` (checkpoint / suspend flush). */
async function persistTsStats(active: ActiveRecording): Promise<void> {
  if (!active.recordingId || !isLeaderLockHeld()) return
  await prisma.recording.updateMany({
    where: { id: active.recordingId, status: 'recording' },
    data: totalTsStats(active)
  })
}

function recordingRef(active: ActiveRecording) {
  const { recordingId, scheduleId, channelId, title } = active
  return { recordingId, scheduleId, channelId, title }
}

/** disk_low webhook (rate-limited by the notifier); statfs when free space is not already known. */
async function emitDiskLow(reason: string | null, knownFreeBytes?: number): Promise<void> {
  if (reason !== 'disk_full') return
  const freeBytes = knownFreeBytes ?? (await checkRecordingDiskSpace(env.RECORDINGS_DIR, 0)).freeBytes
  if (freeBytes === undefined) return
  const requiredBytes = env.RECORDING_MIN_FREE_MB * 1024 * 1024
  emitWebhook({ event: 'disk_low', data: { dir: env.RECORDINGS_DIR, freeBytes, requiredBytes } })
}

async function upsertRecordingRow(active: ActiveRecording, tmpPath: string): Promise<boolean> {
  const { scheduleId } = active
  const existing = await prisma.recording.findUnique({ where: { scheduleId }, select: { id: true, status: true } })
  if (existing?.status === 'completed') {
    await prisma.recordingSchedule.updateMany({
      where: { id: scheduleId, status: 'recording' },
      data: { status: 'completed', failureReason: null }
    })
    emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: 'completed' })
    active.alreadyCompleted = true
    return false
  }
  const data = {
    status: 'recording' as const,
    title: active.title,
    startedAt: active.startedAt,
    tempFilePath: tmpPath,
    filePath: null,
    endedAt: null,
    sizeBytes: null,
    durationSec: null,
    isPartial: false,
    warningReason: null,
    // A fresh recording (incl. a retry of a failed row) starts its packet diagnostics from zero.
    ...ZERO_TS_STATS
  }
  const row = existing
    ? await prisma.recording.update({ where: { id: existing.id }, data })
    : await prisma.recording.create({ data: { scheduleId, channelId: active.channelId, ...data } })
  active.recordingId = row.id
  return true
}

/** mkdir + free-space check BEFORE opening a tuner, then the Recording row and the file writer. */
async function prepareRecording(
  active: ActiveRecording,
  resume: ResumeInfo | null
): Promise<RecordingFileWriter | null> {
  const { scheduleId, abortController } = active
  try {
    await mkdir(env.RECORDINGS_DIR, { recursive: true })
  } catch (err) {
    rmgrLogger.error({ scheduleId, dir: env.RECORDINGS_DIR, err }, 'failed to create RECORDINGS_DIR')
    active.interruptedReason = 'disk_error'
    return null
  }
  const disk = await checkRecordingDiskSpace(env.RECORDINGS_DIR, env.RECORDING_MIN_FREE_MB * 1024 * 1024)
  if (!disk.ok) {
    rmgrLogger.error({ scheduleId, freeBytes: disk.freeBytes, reason: disk.reason }, 'insufficient recording disk')
    void emitDiskLow(disk.reason, disk.freeBytes)
    active.interruptedReason = disk.reason
    return null
  }
  if (abortController.signal.aborted) return null
  const tmpPath =
    resume?.tmpPath ??
    path.join(env.RECORDINGS_DIR, `${buildSafeFilename(active.startedAt, scheduleId, active.title)}.tmp.ts`)
  active.tmpPath = tmpPath
  active.finalPath = deriveFinalRecordingPath(tmpPath)
  try {
    if (resume) {
      active.recordingId = resume.recordingId
      const row = await prisma.recording.update({
        where: { id: resume.recordingId },
        data: resume.tmpPath !== tmpPath ? { tempFilePath: tmpPath } : {},
        select: { dropCount: true, errorCount: true, scrambleCount: true }
      })
      // Continue from the last checkpoint (bytes after it, lost by the crash, are not rescanned).
      active.baseTsStats = addTsStats(ZERO_TS_STATS, row)
    } else if (!(await upsertRecordingRow(active, tmpPath))) {
      return null
    }
  } catch (err) {
    rmgrLogger.error({ scheduleId, err }, 'failed to prepare Recording row')
    active.interruptedReason = 'db_error'
    return null
  }
  if (active.recordingId)
    emitRecordingEvent({ type: 'status-changed', recordingId: active.recordingId, status: 'recording' })
  if (abortController.signal.aborted) return null
  try {
    const writer = await RecordingFileWriter.open(tmpPath, { append: resume !== null })
    active.bytesWritten = writer.size
    active.sessionTsStats = () => writer.getPacketStats()
    return writer
  } catch (err) {
    rmgrLogger.error({ scheduleId, tmpPath, err }, 'failed to open recording file')
    active.interruptedReason = err instanceof DiskWriteError ? err.reason : 'disk_error'
    return null
  }
}

const openMirakcStream: OpenRecordingStream = (channelId, signal) =>
  mirakcClient.openLiveStream(channelId, signal, { priority: RECORDING_PRIORITY })

export async function runRecordingSession(active: ActiveRecording, resume: ResumeInfo | null): Promise<void> {
  try {
    const writer = await prepareRecording(active, resume)
    if (!writer) return
    if (active.abortController.signal.aborted) {
      await writer.close().catch(() => {})
      return
    }
    active.phase = 'streaming'
    armEndTimer(active)
    const window = { startedAt: active.startedAt.toISOString(), endAt: new Date(active.endAtMs).toISOString() }
    if (!resume) emitWebhook({ event: 'recording_started', data: { ...recordingRef(active), ...window } })
    await runRecordingStreamLoop(active, writer, openMirakcStream, rmgrLogger, {
      onStatsCheckpoint: () => persistTsStats(active)
    })
  } catch (err) {
    rmgrLogger.error({ scheduleId: active.scheduleId, err }, 'recording session crashed')
    active.interruptedReason ??= 'recording_error'
  }
}

export function armEndTimer(active: ActiveRecording): void {
  if (active.endTimer) clearTimeout(active.endTimer)
  active.endTimer = setTimeout(
    () => {
      if (active.abortController.signal.aborted) return
      rmgrLogger.info({ scheduleId: active.scheduleId }, 'endAt reached — stopping TS stream')
      if (active.stopMode === 'none') active.stopMode = 'end_reached'
      active.abortController.abort(new Error('end_reached'))
    },
    Math.max(0, active.endAtMs - Date.now())
  )
  active.endTimer.unref?.()
}

export async function commitFinalisation(active: ActiveRecording): Promise<void> {
  active.phase = 'finalising'
  if (active.endTimer) clearTimeout(active.endTimer)
  active.endTimer = null
  const { scheduleId, recordingId, tmpPath, finalPath, interruptedReason: reason } = active
  if (active.alreadyCompleted) return
  if (active.stopMode === 'server_suspend') {
    // Flush the latest counters so the resumed session continues from an exact base.
    await persistTsStats(active).catch((err) => rmgrLogger.warn({ scheduleId, err }, 'TS stats suspend flush failed'))
    rmgrLogger.info({ scheduleId, recordingId, tmpPath }, 'recording suspended for restart (left at recording)')
    return
  }
  const endedAt = new Date()
  const durationSec = Math.max(0, Math.round((endedAt.getTime() - active.startedAt.getTime()) / 1000))
  let size = 0
  if (tmpPath) {
    try {
      size = await alignTsFileToPacketBoundary(tmpPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        rmgrLogger.error({ scheduleId, tmpPath, err }, 'failed to align recording file; preserving temp file')
        await failRecording(active, endedAt, durationSec, 'disk_error', true)
        return
      }
      size = 0
    }
  }

  if (size > 0 && tmpPath && finalPath && recordingId) {
    try {
      await rename(tmpPath, finalPath)
    } catch (err) {
      rmgrLogger.error({ scheduleId, tmpPath, err }, 'failed to rename recording file; keeping temp file')
      await failRecording(active, endedAt, durationSec, 'disk_error', true)
      return
    }
    const isPartial = reason !== null || active.startedLate || active.resumedFromCrash
    const stats = totalTsStats(active)
    const baseWarning =
      reason ?? (active.resumedFromCrash ? 'server_restart' : active.startedLate ? 'late_start' : null)
    const warningReason = baseWarning ?? (stats.dropCount >= env.TS_DROP_WARNING_THRESHOLD ? 'ts_drops' : null)
    const failureReason = reason && FAULT_REASONS.has(reason) ? reason : null
    // Completion, packet stats and the auto-encode intent commit atomically.
    const encodeJobId = await prisma.$transaction(async (tx) => {
      await tx.recording.update({
        where: { id: recordingId },
        data: {
          status: 'completed',
          title: active.title,
          filePath: finalPath,
          tempFilePath: null,
          sizeBytes: BigInt(size),
          endedAt,
          durationSec,
          isPartial,
          warningReason,
          ...stats
        }
      })
      const [sched] = await tx.recordingSchedule.updateManyAndReturn({
        where: { id: scheduleId },
        data: { status: 'completed', failureReason },
        select: { encodeProfileId: true }
      })
      return createAutoEncodeJobInTx(tx, { recordingId, encodeProfileId: sched?.encodeProfileId })
    })
    emitRecordingEvent({ type: 'status-changed', recordingId, status: 'completed' })
    emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: 'completed' })
    const summary = { durationSec, sizeBytes: size, isPartial, warningReason, ...stats }
    rmgrLogger.info({ scheduleId, recordingId, ...summary }, 'recording finalised')
    const window = { startedAt: active.startedAt.toISOString(), endedAt: endedAt.toISOString() }
    emitWebhook({ event: 'recording_completed', data: { ...recordingRef(active), ...summary, ...window } })
    void emitDiskLow(reason)
    if (encodeJobId) notifyEncodeJobEnqueued()
    void ensureRecordingThumbnail({
      id: recordingId,
      filePath: finalPath,
      durationSec,
      status: 'completed',
      thumbnailUrl: null
    })
    void enforceKeepLatestN(active.ruleId).catch((err) => rmgrLogger.warn({ scheduleId, err }, 'retention failed'))
    return
  }
  await failRecording(active, endedAt, durationSec, null, false)
}

async function failRecording(
  active: ActiveRecording,
  endedAt: Date,
  durationSec: number,
  overrideReason: string | null,
  keepTmp: boolean
): Promise<void> {
  const { scheduleId, recordingId, tmpPath } = active
  if (tmpPath && !keepTmp) await rm(tmpPath, { force: true }).catch(() => {})
  const reason = overrideReason ?? active.interruptedReason ?? 'empty_recording'
  const userStop = active.stopMode === 'user_stop' && overrideReason === null
  const scheduleData = userStop
    ? { status: 'cancelled' as const, failureReason: null }
    : { status: 'failed' as const, failureReason: reason }
  await prisma.$transaction([
    prisma.recording.updateMany({
      where: { scheduleId, status: { not: 'completed' } },
      data: {
        status: 'failed',
        filePath: null,
        tempFilePath: keepTmp ? tmpPath : null,
        isPartial: false,
        warningReason: reason,
        endedAt,
        durationSec,
        ...totalTsStats(active)
      }
    }),
    prisma.recordingSchedule.updateMany({ where: { id: scheduleId, status: 'recording' }, data: scheduleData })
  ])
  if (recordingId) emitRecordingEvent({ type: 'status-changed', recordingId, status: 'failed' })
  emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: scheduleData.status })
  rmgrLogger.warn({ scheduleId, recordingId, reason, stopMode: active.stopMode }, 'recording produced no usable file')
  if (!userStop) emitWebhook({ event: 'recording_failed', data: { ...recordingRef(active), reason } })
  void emitDiskLow(reason)
}

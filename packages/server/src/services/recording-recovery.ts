// Idempotent startup crash recovery for recordings (file helpers live in recording-recovery-files.ts):
// adopt pre-committed final files, resume still-on-air broadcasts in place (status stays
// 'recording'), salvage ended `.tmp.ts` files, reconcile orphan rows, and sweep temp files safely.

import { stat } from 'node:fs/promises'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { createAutoEncodeJobInTx } from '@server/services/encode-auto-enqueue'
import { notifyEncodeJobEnqueued } from '@server/services/encode-hooks'
import { enforceKeepLatestN } from '@server/services/recording-deletion'
import { emitRecordingEvent } from '@server/services/recording-events'
import {
  listRecordingDir,
  locateArtifacts,
  type RecordingLike,
  salvageArtifacts,
  sweepTempFiles
} from '@server/services/recording-recovery-files'
import { ensureRecordingThumbnail } from '@server/services/recording-thumbnail'
import { alignTsFileToPacketBoundary } from '@server/services/recording-writer'
import { clampInt32 } from '@server/services/ts-packet-scanner'
import { emitWebhook } from '@server/services/webhook-bus'

export const MIN_CATCHUP_REMAINING_MS = 60_000

const recLogger = logger.child({ module: 'recording-recovery' })

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RecoveryDb = Pick<typeof prisma, 'recordingSchedule' | 'recording' | '$transaction'>

type ScheduleLike = {
  id: string
  channelId: string
  title: string
  startAt: Date
  ruleId: string | null
  /** Phase 2: non-null queues a post-recording encode atomically with completion. */
  encodeProfileId?: string | null
}

export type ResumeTarget = {
  schedule: ScheduleLike & { endAt: Date }
  recording: { id: string; startedAt: Date; tempFilePath: string | null }
}

export type RecoveryDeps = {
  /** Starts appending to the recording; must register it as active synchronously. */
  resume: (target: ResumeTarget) => void
  db?: RecoveryDb
  enforceRetention?: (ruleId: string | null) => Promise<unknown>
  now?: number
}

export type RecoverySummary = { adopted: number; resumed: number; salvaged: number; failed: number; orphans: number }

// ---------------------------------------------------------------------------
// DB commit helpers
// ---------------------------------------------------------------------------

type CommitOpts = {
  now: number
  /** null preserves the existing row's isPartial/warningReason (adoption of a renamed file). */
  warning: string | null
  /** Parent schedule statuses that may be moved to `completed`. */
  scheduleFrom: Array<'recording' | 'failed' | 'pending'>
}

async function commitCompleted(
  db: RecoveryDb,
  sched: ScheduleLike,
  rec: RecordingLike | null,
  finalPath: string,
  size: number,
  opts: CommitOpts
): Promise<void> {
  const st = await stat(finalPath)
  const startedAt = rec?.startedAt ?? sched.startAt
  const endedAt = new Date(Math.min(opts.now, Math.max(startedAt.getTime(), st.mtimeMs)))
  const durationSec = Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000))
  const common = {
    status: 'completed' as const,
    filePath: finalPath,
    tempFilePath: null,
    sizeBytes: BigInt(size),
    endedAt,
    durationSec
  }
  // Completion + auto-encode intent commit atomically (a crash can't drop the queued encode).
  const { row, schedCount, encodeJobId } = await db.$transaction(async (tx) => {
    const row = await tx.recording.upsert({
      where: { scheduleId: sched.id },
      create: {
        scheduleId: sched.id,
        channelId: sched.channelId,
        title: sched.title,
        startedAt,
        ...common,
        isPartial: true,
        warningReason: opts.warning ?? 'server_restart'
      },
      update: { ...common, ...(opts.warning ? { isPartial: true, warningReason: opts.warning } : {}) }
    })
    const schedRes = await tx.recordingSchedule.updateMany({
      where: { id: sched.id, status: { in: opts.scheduleFrom } },
      data: { status: 'completed', failureReason: null }
    })
    const encodeJobId = await createAutoEncodeJobInTx(tx, {
      recordingId: row.id,
      encodeProfileId: sched.encodeProfileId
    })
    return { row, schedCount: schedRes.count, encodeJobId }
  })
  emitRecordingEvent({ type: 'status-changed', recordingId: row.id, status: 'completed' })
  if (schedCount > 0) emitRecordingEvent({ type: 'schedule-updated', scheduleId: sched.id, status: 'completed' })
  if (encodeJobId) notifyEncodeJobEnqueued()
  // TS counters are the last persisted checkpoint (bytes after it were written before the crash and
  // are not rescanned): upsert `update` never touches them, so they are preserved as-is.
  emitWebhook({
    event: 'recording_completed',
    data: {
      recordingId: row.id,
      scheduleId: sched.id,
      channelId: sched.channelId,
      title: row.title,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationSec,
      sizeBytes: size,
      isPartial: row.isPartial,
      warningReason: row.warningReason,
      dropCount: clampInt32(row.dropCount ?? 0),
      errorCount: clampInt32(row.errorCount ?? 0),
      scrambleCount: clampInt32(row.scrambleCount ?? 0)
    }
  })
  void ensureRecordingThumbnail(
    { id: row.id, filePath: finalPath, durationSec, status: 'completed', thumbnailUrl: null },
    { priority: 'background' }
  )
}

async function commitFailed(
  db: RecoveryDb,
  sched: Pick<ScheduleLike, 'id' | 'channelId' | 'title'>,
  recordingId: string | null,
  schedule: { status: 'failed' | 'cancelled'; failureReason: string | null } | null
): Promise<void> {
  const scheduleId = sched.id
  const recordingOp = db.recording.updateMany({
    where: { scheduleId, status: { not: 'completed' } },
    data: { status: 'failed', filePath: null, tempFilePath: null, endedAt: new Date() }
  })
  let schedCount = 0
  if (schedule) {
    const [, schedRes] = await db.$transaction([
      recordingOp,
      db.recordingSchedule.updateMany({ where: { id: scheduleId, status: 'recording' }, data: schedule })
    ])
    schedCount = schedRes.count
  } else {
    await recordingOp
  }
  if (recordingId) emitRecordingEvent({ type: 'status-changed', recordingId, status: 'failed' })
  if (schedule && schedCount > 0) emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: schedule.status })
  // `cancelled` is a user stop: never announced as a failure.
  if (schedule?.status === 'cancelled') return
  const ref = { recordingId, scheduleId, channelId: sched.channelId, title: sched.title }
  emitWebhook({ event: 'recording_failed', data: { ...ref, reason: schedule?.failureReason ?? 'server_restart' } })
}

// ---------------------------------------------------------------------------
// Startup recovery
// ---------------------------------------------------------------------------

type RecoveryCtx = {
  db: RecoveryDb
  now: number
  entries: string[]
  protectedTmp: Set<string>
  resumeQueue: ResumeTarget[]
  retentionRules: Set<string>
  summary: RecoverySummary
}

type StuckSchedule = ScheduleLike & {
  endAt: Date
  recording: (RecordingLike & { status: string }) | null
}

async function recoverSchedule(ctx: RecoveryCtx, s: StuckSchedule): Promise<void> {
  const { db, now } = ctx
  const rec = s.recording
  if (rec?.status === 'completed') {
    const res = await db.recordingSchedule.updateMany({
      where: { id: s.id, status: 'recording' },
      data: { status: 'completed', failureReason: null }
    })
    if (res.count > 0) emitRecordingEvent({ type: 'schedule-updated', scheduleId: s.id, status: 'completed' })
    ctx.summary.adopted += 1
    return
  }

  const art = await locateArtifacts(s.id, rec, ctx.entries)
  if (!art.finalPath && s.endAt.getTime() - now >= MIN_CATCHUP_REMAINING_MS) {
    // Still on air: keep the schedule pinned at 'recording' (no pending round-trip) and resume in place.
    if (art.tmpPath) {
      await alignTsFileToPacketBoundary(art.tmpPath)
      ctx.protectedTmp.add(art.tmpPath)
    }
    const data = {
      status: 'recording' as const,
      isPartial: true,
      warningReason: 'server_restart',
      tempFilePath: art.tmpPath,
      filePath: null,
      endedAt: null,
      sizeBytes: null,
      durationSec: null
    }
    const row = rec
      ? await db.recording.update({ where: { id: rec.id }, data })
      : await db.recording.create({
          data: { scheduleId: s.id, channelId: s.channelId, title: s.title, startedAt: new Date(now), ...data }
        })
    ctx.resumeQueue.push({
      schedule: s,
      recording: { id: row.id, startedAt: row.startedAt, tempFilePath: art.tmpPath }
    })
    ctx.summary.resumed += 1
    return
  }

  const salvaged = await salvageArtifacts(art)
  if (salvaged) {
    const warning = salvaged.adopted && rec ? null : 'server_restart'
    await commitCompleted(db, s, rec, salvaged.path, salvaged.size, { now, warning, scheduleFrom: ['recording'] })
    if (s.ruleId) ctx.retentionRules.add(s.ruleId)
    if (salvaged.adopted) ctx.summary.adopted += 1
    else ctx.summary.salvaged += 1
    return
  }
  await commitFailed(db, s, rec?.id ?? null, { status: 'failed', failureReason: 'server_restart' })
  ctx.summary.failed += 1
}

type OrphanRecording = RecordingLike & { scheduleId: string; schedule: ScheduleLike & { status: string } }

async function reconcileOrphan(ctx: RecoveryCtx, r: OrphanRecording): Promise<void> {
  const salvaged = await salvageArtifacts(await locateArtifacts(r.scheduleId, r, ctx.entries))
  if (salvaged) {
    await commitCompleted(ctx.db, r.schedule, r, salvaged.path, salvaged.size, {
      now: ctx.now,
      warning: 'server_restart',
      scheduleFrom: ['failed', 'pending']
    })
    if (r.schedule.ruleId) ctx.retentionRules.add(r.schedule.ruleId)
  } else {
    await commitFailed(ctx.db, r.schedule, r.id, null)
  }
  ctx.summary.orphans += 1
}

export async function recoverCrashedRecordings(deps: RecoveryDeps): Promise<RecoverySummary> {
  const ctx: RecoveryCtx = {
    db: deps.db ?? prisma,
    now: deps.now ?? Date.now(),
    entries: await listRecordingDir(),
    protectedTmp: new Set(),
    resumeQueue: [],
    retentionRules: new Set(),
    summary: { adopted: 0, resumed: 0, salvaged: 0, failed: 0, orphans: 0 }
  }

  const schedules = await ctx.db.recordingSchedule.findMany({
    where: { status: 'recording' },
    include: { recording: true }
  })
  for (const s of schedules) {
    await recoverSchedule(ctx, s).catch((err) => recLogger.error({ scheduleId: s.id, err }, 'schedule recovery failed'))
  }

  const orphans = await ctx.db.recording.findMany({
    where: { status: 'recording', schedule: { status: { not: 'recording' } } },
    include: { schedule: true }
  })
  for (const r of orphans) {
    await reconcileOrphan(ctx, r).catch((err) => recLogger.error({ recordingId: r.id, err }, 'orphan recovery failed'))
  }

  // Sweep BEFORE resuming so a freshly created (0-byte) resume file can never be swept away.
  await sweepTempFiles(ctx.protectedTmp).catch((err) => recLogger.warn({ err }, 'temp file sweep failed'))

  for (const target of ctx.resumeQueue) {
    try {
      deps.resume(target)
    } catch (err) {
      recLogger.error({ scheduleId: target.schedule.id, err }, 'failed to resume recording')
    }
  }
  const retention = deps.enforceRetention ?? enforceKeepLatestN
  for (const ruleId of ctx.retentionRules) {
    void retention(ruleId).catch((err) => recLogger.warn({ ruleId, err }, 'retention after recovery failed'))
  }
  if (Object.values(ctx.summary).some((n) => n > 0)) recLogger.warn(ctx.summary, 'recovered recordings after restart')
  return ctx.summary
}

/**
 * Stop a schedule stuck at 'recording' with no in-memory recording (stale DB state): salvage the
 * non-empty file as a completed partial, otherwise fail the Recording and cancel the schedule.
 */
export async function reconcileStoppedOrphan(scheduleId: string, db: RecoveryDb = prisma): Promise<boolean> {
  const s = await db.recordingSchedule.findUnique({ where: { id: scheduleId }, include: { recording: true } })
  if (!s || s.status !== 'recording') return false
  const rec = s.recording
  const salvaged = await salvageArtifacts(await locateArtifacts(s.id, rec, await listRecordingDir()))
  if (salvaged) {
    await commitCompleted(db, s, rec, salvaged.path, salvaged.size, {
      now: Date.now(),
      warning: 'user_stopped',
      scheduleFrom: ['recording']
    })
    void enforceKeepLatestN(s.ruleId).catch((err) => recLogger.warn({ scheduleId, err }, 'retention failed'))
  } else {
    await commitFailed(db, s, rec?.id ?? null, { status: 'cancelled', failureReason: null })
  }
  return true
}

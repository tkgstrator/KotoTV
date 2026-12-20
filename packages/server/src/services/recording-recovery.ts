// Single-instance advisory lock + idempotent startup crash recovery for recordings:
// adopt pre-committed final files, resume still-on-air broadcasts in place (status stays
// 'recording'), salvage ended `.tmp.ts` files, reconcile orphan rows, and sweep temp files safely.

import { readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { deriveFinalRecordingPath, RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPath } from '@server/lib/recording-files'
import { enforceKeepLatestN } from '@server/services/recording-deletion'
import { emitRecordingEvent } from '@server/services/recording-events'
import { ensureRecordingThumbnail, isActiveTempFile } from '@server/services/recording-thumbnail'
import { alignTsFileToPacketBoundary } from '@server/services/recording-writer'

export const MIN_CATCHUP_REMAINING_MS = 60_000
const TMP_TS_RE = /\.tmp\.ts$/i
const ANY_TMP_MEDIA_RE = /\.tmp\.(ts|mp4)$/i

const recLogger = logger.child({ module: 'recording-recovery' })

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RecoveryDb = Pick<typeof prisma, 'recordingSchedule' | 'recording' | '$transaction'>

type ScheduleLike = { id: string; channelId: string; title: string; startAt: Date; ruleId: string | null }
type RecordingLike = { id: string; startedAt: Date; filePath: string | null; tempFilePath: string | null }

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

type Artifacts = { finalPath: string | null; tmpPath: string | null }

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

async function listRecordingDir(): Promise<string[]> {
  try {
    return await readdir(env.RECORDINGS_DIR)
  } catch {
    return []
  }
}

/** Locate a schedule's final file (checked first) and `.tmp.ts`, via DB paths then the legacy `_<id8>_` glob. */
async function locateArtifacts(scheduleId: string, rec: RecordingLike | null, entries: string[]): Promise<Artifacts> {
  const tag = `_${scheduleId.slice(0, 8)}_`
  const legacy = entries.filter((n) => n.includes(tag)).map((n) => path.join(env.RECORDINGS_DIR, n))
  const finals = [
    rec?.filePath ?? null,
    rec?.tempFilePath ? deriveFinalRecordingPath(rec.tempFilePath) : null,
    ...legacy.filter((p) => RECORDING_MEDIA_EXT_RE.test(p) && !ANY_TMP_MEDIA_RE.test(p))
  ]
  let finalPath: string | null = null
  for (const candidate of new Set(finals)) {
    if (!candidate || ANY_TMP_MEDIA_RE.test(candidate)) continue
    const safe = await resolveSafeRecordingPath(candidate, {
      allowedExts: RECORDING_MEDIA_EXT_RE,
      requireNonEmpty: true
    })
    if (safe && !ANY_TMP_MEDIA_RE.test(safe)) {
      finalPath = safe
      break
    }
  }
  let tmpPath: string | null = null
  for (const candidate of new Set([rec?.tempFilePath ?? null, ...legacy.filter((p) => TMP_TS_RE.test(p))])) {
    if (!candidate) continue
    const safe = await resolveSafeRecordingPath(candidate, { allowedExts: TMP_TS_RE })
    if (safe) {
      tmpPath = safe
      break
    }
  }
  return { finalPath, tmpPath }
}

async function alignIfTs(filePath: string): Promise<number> {
  if (/\.ts$/i.test(filePath)) return alignTsFileToPacketBoundary(filePath)
  return (await stat(filePath)).size
}

/** Prefer an existing final file; else align + rename a non-empty `.tmp.ts`; else remove confirmed-empty tmp. */
async function salvageArtifacts(art: Artifacts): Promise<{ path: string; size: number; adopted: boolean } | null> {
  if (art.finalPath) {
    try {
      const size = await alignIfTs(art.finalPath)
      if (size > 0) return { path: art.finalPath, size, adopted: true }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  if (art.tmpPath) {
    let size: number
    try {
      size = await alignTsFileToPacketBoundary(art.tmpPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      // Preserve the temp file on I/O errors — never unlink a potentially recoverable recording.
      throw err
    }
    if (size > 0) {
      const finalPath = deriveFinalRecordingPath(art.tmpPath)
      await rename(art.tmpPath, finalPath)
      return { path: finalPath, size, adopted: false }
    }
    await rm(art.tmpPath, { force: true }).catch(() => {})
  }
  return null
}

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
  const [row, schedRes] = await db.$transaction([
    db.recording.upsert({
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
    }),
    db.recordingSchedule.updateMany({
      where: { id: sched.id, status: { in: opts.scheduleFrom } },
      data: { status: 'completed', failureReason: null }
    })
  ])
  emitRecordingEvent({ type: 'status-changed', recordingId: row.id, status: 'completed' })
  if (schedRes.count > 0) emitRecordingEvent({ type: 'schedule-updated', scheduleId: sched.id, status: 'completed' })
  void ensureRecordingThumbnail(
    { id: row.id, filePath: finalPath, durationSec, status: 'completed', thumbnailUrl: null },
    { priority: 'background' }
  )
}

async function commitFailed(
  db: RecoveryDb,
  scheduleId: string,
  recordingId: string | null,
  schedule: { status: 'failed' | 'cancelled'; failureReason: string | null } | null
): Promise<void> {
  const recordingOp = db.recording.updateMany({
    where: { scheduleId, status: { not: 'completed' } },
    data: { status: 'failed', filePath: null, tempFilePath: null, endedAt: new Date() }
  })
  if (!schedule) {
    await recordingOp
    if (recordingId) emitRecordingEvent({ type: 'status-changed', recordingId, status: 'failed' })
    return
  }
  const [, schedRes] = await db.$transaction([
    recordingOp,
    db.recordingSchedule.updateMany({ where: { id: scheduleId, status: 'recording' }, data: schedule })
  ])
  if (recordingId) emitRecordingEvent({ type: 'status-changed', recordingId, status: 'failed' })
  if (schedRes.count > 0) emitRecordingEvent({ type: 'schedule-updated', scheduleId, status: schedule.status })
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
  await commitFailed(db, s.id, rec?.id ?? null, { status: 'failed', failureReason: 'server_restart' })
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
    await commitFailed(ctx.db, r.scheduleId, r.id, null)
  }
  ctx.summary.orphans += 1
}

/** Remove abandoned `.tmp.jpg` and empty `.tmp.ts`; NEVER delete a non-empty temp recording. */
async function sweepTempFiles(protectedTmp: Set<string>): Promise<void> {
  const entries = await listRecordingDir()
  const realDir = await realpath(env.RECORDINGS_DIR).catch(() => env.RECORDINGS_DIR)
  for (const name of entries) {
    const fullPath = path.join(env.RECORDINGS_DIR, name)
    const realPath = path.join(realDir, name)
    if (name.endsWith('.tmp.jpg')) {
      if (isActiveTempFile(fullPath) || isActiveTempFile(realPath)) continue
      await rm(fullPath, { force: true }).catch(() => {})
      recLogger.info({ name }, 'removed leftover temporary thumbnail file')
      continue
    }
    if (!ANY_TMP_MEDIA_RE.test(name) || protectedTmp.has(realPath) || protectedTmp.has(fullPath)) continue
    const st = await stat(fullPath).catch(() => null)
    if (!st?.isFile()) continue
    if (st.size === 0) {
      await rm(fullPath, { force: true }).catch(() => {})
      recLogger.info({ name }, 'removed empty temporary recording file')
    } else {
      recLogger.warn({ name, size: st.size }, 'unreferenced non-empty temp recording left on disk')
    }
  }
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
    await commitFailed(db, s.id, rec?.id ?? null, { status: 'cancelled', failureReason: null })
  }
  return true
}

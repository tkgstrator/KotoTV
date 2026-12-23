// Atomic recording deletion (conditional DB delete + thumbnail cancel + artifact/cache cleanup)
// and per-rule `keepLatestN` retention enforcement.
//
// Phase 2 ordering (encode-safe): tombstone + cancel + AWAIT every encode job of the recording
// FIRST, then take withRecordingMediaLock (serializing with the encode swap commit), re-read the
// fresh Recording + EncodeJob paths, delete the row (cascading the jobs) and unlink everything.

import { rm } from 'node:fs/promises'
import { ENCODE_TEMP_OUTPUT_RE } from '@server/lib/ffmpeg-encode'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPath, resolveSafeThumbnailPath } from '@server/lib/recording-files'
import { cancelEncodeJobsForRecordingHook } from '@server/services/encode-hooks'
import { emitRecordingEvent } from '@server/services/recording-events'
import { withRecordingMediaLock } from '@server/services/recording-media-lock'
import { cancelRecordingThumbnail } from '@server/services/recording-thumbnail'
import type { DeleteRecordingResult } from '@server/services/recording-types'
import { streamManager } from '@server/services/stream-manager'

const delLogger = logger.child({ module: 'recording-deletion' })
const TMP_MEDIA_EXT_RE = /\.tmp\.(ts|mp4|mkv)$/i

export type DeletableRecording = {
  id: string
  filePath: string | null
  tempFilePath: string | null
  protected: boolean
  status: string
}

const DELETABLE_SELECT = { id: true, filePath: true, tempFilePath: true, protected: true, status: true } as const

async function classifyFailedDelete(recordingId: string): Promise<DeleteRecordingResult> {
  const current = await prisma.recording.findUnique({
    where: { id: recordingId },
    select: { status: true, protected: true }
  })
  if (!current) return 'not_found'
  if (current.status === 'recording') return 'in_progress'
  if (current.protected) return 'protected'
  return 'not_found'
}

type ArtifactPaths = { media: string[]; temps: string[] }

/** Fresh DB paths of every artifact of a recording (media, temp, original, encode outputs). */
async function readArtifactPaths(recordingId: string): Promise<ArtifactPaths> {
  const [rec, jobs] = await Promise.all([
    prisma.recording.findUnique({
      where: { id: recordingId },
      select: { filePath: true, tempFilePath: true, originalFilePath: true }
    }),
    prisma.encodeJob.findMany({
      where: { recordingId },
      select: { outputPath: true, tempOutputPath: true, pendingOriginalDeletePaths: true }
    })
  ])
  const media = new Set<string>()
  const temps = new Set<string>()
  for (const p of [rec?.filePath, rec?.originalFilePath]) if (p) media.add(p)
  if (rec?.tempFilePath) temps.add(rec.tempFilePath)
  for (const job of jobs) {
    if (job.outputPath) media.add(job.outputPath)
    if (job.tempOutputPath) temps.add(job.tempOutputPath)
    for (const p of job.pendingOriginalDeletePaths) media.add(p)
  }
  return { media: [...media], temps: [...temps] }
}

/** Resolve to safe paths strictly inside RECORDINGS_DIR (incl. `_thumb.jpg` of every media path). */
async function resolveArtifactPaths({ media, temps }: ArtifactPaths): Promise<string[]> {
  const resolved = await Promise.all([
    ...media.map((p) => resolveSafeRecordingPath(p, { allowedExts: RECORDING_MEDIA_EXT_RE })),
    ...media.map((p) => resolveSafeThumbnailPath(p)),
    ...temps.map((p) =>
      resolveSafeRecordingPath(p, {
        allowedExts: ENCODE_TEMP_OUTPUT_RE.test(p) ? ENCODE_TEMP_OUTPUT_RE : TMP_MEDIA_EXT_RE
      })
    )
  ])
  return [...new Set(resolved.filter((p): p is string => p !== null))]
}

/**
 * Delete a recording row and its on-disk artifacts. The DB delete is conditional
 * (`status != recording`, and `protected = false` unless allowProtected) so a concurrent
 * PATCH protected=true or a resumed recording can never lose the race.
 */
export async function deleteRecordingRecordAndArtifacts(
  recording: DeletableRecording,
  opts: { allowProtected?: boolean } = {}
): Promise<DeleteRecordingResult> {
  const allowProtected = opts.allowProtected === true
  if (recording.status === 'recording') return 'in_progress'
  if (recording.protected && !allowProtected) return 'protected'

  // Never hold the media lock while waiting for an encode: the job's swap needs that lock.
  await cancelEncodeJobsForRecordingHook(recording.id)

  const outcome = await withRecordingMediaLock(recording.id, async () => {
    // Fresh paths: an encode swap may have replaced filePath since the caller read the row.
    const artifacts = await readArtifactPaths(recording.id)
    const res = await prisma.recording.deleteMany({
      where: {
        id: recording.id,
        status: { not: 'recording' },
        ...(allowProtected ? {} : { protected: false })
      }
    })
    if (res.count === 0) return null

    // Kill any in-flight FFmpeg thumbnail job first so it cannot recreate `_thumb.jpg` after cleanup.
    await cancelRecordingThumbnail(recording.id)
    const paths = await resolveArtifactPaths(artifacts)
    const results = await Promise.allSettled([
      streamManager.invalidateRecordingCache(recording.id),
      ...paths.map((p) => rm(p, { force: true }))
    ])
    for (const result of results) {
      if (result.status === 'rejected') {
        delLogger.warn({ recordingId: recording.id, err: result.reason }, 'recording artifact cleanup failed')
      }
    }
    return paths.length
  })
  if (outcome === null) return classifyFailedDelete(recording.id)

  emitRecordingEvent({ type: 'recording-deleted', recordingId: recording.id })
  delLogger.info({ recordingId: recording.id, allowProtected, files: outcome }, 'recording deleted')
  return 'deleted'
}

/** Look up and delete a recording by id. `force` permits deleting a protected recording. */
export async function deleteRecordingById(
  recordingId: string,
  opts: { force?: boolean } = {}
): Promise<DeleteRecordingResult> {
  const row = await prisma.recording.findUnique({ where: { id: recordingId }, select: DELETABLE_SELECT })
  if (!row) return 'not_found'
  return deleteRecordingRecordAndArtifacts(row, { allowProtected: opts.force === true })
}

// ---------------------------------------------------------------------------
// keepLatestN retention
// ---------------------------------------------------------------------------

const retentionChains = new Map<string, Promise<number>>()

async function enforceKeepLatestNUnlocked(ruleId: string): Promise<number> {
  const rule = await prisma.recordingRule.findUnique({ where: { id: ruleId }, select: { keepLatestN: true } })
  if (!rule || rule.keepLatestN <= 0) return 0

  const completed = await prisma.recording.findMany({
    where: { status: 'completed', schedule: { ruleId } },
    orderBy: [{ startedAt: 'desc' }, { createdAt: 'desc' }],
    select: DELETABLE_SELECT
  })
  // Protected recordings neither get deleted nor consume the unprotected retention quota.
  const excess = completed.filter((r) => !r.protected).slice(rule.keepLatestN)
  let deleted = 0
  for (const rec of excess) {
    try {
      if ((await deleteRecordingRecordAndArtifacts(rec, { allowProtected: false })) === 'deleted') deleted += 1
    } catch (err) {
      delLogger.warn({ ruleId, recordingId: rec.id, err }, 'retention delete failed')
    }
  }
  if (deleted > 0) delLogger.info({ ruleId, deleted, keepLatestN: rule.keepLatestN }, 'keepLatestN retention applied')
  return deleted
}

/**
 * Delete the oldest unprotected completed recordings of `ruleId` beyond `rule.keepLatestN`.
 * Serialized per rule. Returns the number of recordings deleted (0 when no rule / no limit).
 */
export function enforceKeepLatestN(ruleId: string | null): Promise<number> {
  if (!ruleId) return Promise.resolve(0)
  const prev = retentionChains.get(ruleId) ?? Promise.resolve(0)
  const next = prev.then(() => enforceKeepLatestNUnlocked(ruleId))
  // The chained copy never rejects, so an unobserved failure cannot become an unhandled rejection.
  const tracked: Promise<number> = next
    .catch(() => 0)
    .finally(() => {
      if (retentionChains.get(ruleId) === tracked) retentionChains.delete(ruleId)
    })
  retentionChains.set(ruleId, tracked)
  return next
}

// Durable original-file deletion sweep (split from encode-queue.ts). Paths queued in
// `EncodeJob.pendingOriginalDeletePaths` leave the durable array ONLY once they are resolved:
// unlinked, confirmed absent (ENOENT), still referenced by the recording, or permanently invalid /
// unsafe. A transient filesystem error (EIO, EACCES, EBUSY, unmounted RECORDINGS_DIR, ...) keeps the
// entry so a later flush retries it instead of silently forgetting the file.

import { rm } from 'node:fs/promises'
import { thumbnailPathFor } from '@server/lib/ffmpeg-encode'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPathChecked } from '@server/lib/recording-files'

const sweepLogger = logger.child({ module: 'encode-pending-deletes' })

const THUMB_EXT_RE = /_thumb\.jpg$/i

/** Unlink one candidate. Returns true when resolved (gone / kept / invalid), false to retry later. */
async function unlinkResolved(p: string, allowedExts: RegExp, keep: ReadonlySet<string>): Promise<boolean> {
  const res = await resolveSafeRecordingPathChecked(p, { allowedExts })
  if (res.status === 'missing' || res.status === 'unsafe') return true
  if (res.status === 'io_error') {
    sweepLogger.warn({ code: res.code }, 'pending original delete deferred (transient I/O error)')
    return false
  }
  if (keep.has(res.path)) return true
  try {
    await rm(res.path, { force: true })
    return true
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'ENOENT') return true
    sweepLogger.warn({ code }, 'pending original unlink failed; will retry')
    return false
  }
}

/**
 * Sweep every durable pending delete of `recordingId`. Returns true when nothing is left queued
 * (all entries resolved), false when some entries were kept for retry.
 */
export async function sweepPendingOriginalDeletes(recordingId: string): Promise<boolean> {
  const jobs = await prisma.encodeJob.findMany({
    where: { recordingId, pendingOriginalDeletePaths: { isEmpty: false } },
    select: { id: true, pendingOriginalDeletePaths: true }
  })
  if (jobs.length === 0) return true
  const rec = await prisma.recording.findUnique({
    where: { id: recordingId },
    select: { filePath: true, originalFilePath: true }
  })
  const live = [rec?.filePath, rec?.originalFilePath].filter((p): p is string => !!p)
  const keep = new Set([...live, ...live.map(thumbnailPathFor)].filter((p): p is string => !!p))
  let unresolved = 0
  for (const job of jobs) {
    const remaining: string[] = []
    for (const p of job.pendingOriginalDeletePaths) {
      if (keep.has(p)) continue
      const mediaDone = await unlinkResolved(p, RECORDING_MEDIA_EXT_RE, keep)
      const thumb = thumbnailPathFor(p)
      const thumbDone = !thumb || keep.has(thumb) || (await unlinkResolved(thumb, THUMB_EXT_RE, keep))
      if (!mediaDone || !thumbDone) remaining.push(p)
    }
    unresolved += remaining.length
    // CAS on the array we read, so a concurrent writer is never clobbered.
    await prisma.encodeJob.updateMany({
      where: { id: job.id, pendingOriginalDeletePaths: { equals: job.pendingOriginalDeletePaths } },
      data: { pendingOriginalDeletePaths: remaining }
    })
  }
  sweepLogger.info({ recordingId, jobs: jobs.length, unresolved }, 'flushed pending original deletes')
  return unresolved === 0
}

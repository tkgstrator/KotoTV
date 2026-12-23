// Encode swap commit (split from encode-runner.ts): publish the validated temp output without clobbering,
// preserve the thumbnail and CAS the Recording + EncodeJob rows in ONE transaction, all under the
// per-recording media lock. Failure handling distinguishes deliberate rollbacks (sentinels) from
// unexpected transaction errors: the latter are reconciled against the authoritative rows BEFORE
// any file is unlinked, so a lost commit ack never deletes the committed output and a genuine
// rollback never strands the job as `running`.

import { constants } from 'node:fs'
import { copyFile, link, rm } from 'node:fs/promises'
import path from 'node:path'
import type { Prisma } from '@server/generated/prisma/client'
import { fallbackFinalOutputPath, planOriginalRetention, thumbnailPathFor } from '@server/lib/ffmpeg-encode'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import {
  resolveSafeRecordingDestination,
  resolveSafeRecordingPath,
  resolveSafeThumbnailPath
} from '@server/lib/recording-files'
import type { EncodeRunnerDeps, RunningEntry } from '@server/services/encode-runner'
import { getLeaderGeneration, isLeaderLockHeld } from '@server/services/recording-lock'
import { withRecordingMediaLock } from '@server/services/recording-media-lock'

const swapLogger = logger.child({ module: 'encode-swap' })

export type Outcome =
  | { kind: 'noop' }
  | { kind: 'aborted'; reason?: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'completed'; originalSizeBytes: number; encodedSizeBytes: number }

export const NOOP: Outcome = { kind: 'noop' }
export const ABORTED: Outcome = { kind: 'aborted' }
export const fail = (reason: string): Outcome => ({ kind: 'failed', reason })

export const fencedFor = (entry: RunningEntry) => () => isLeaderLockHeld() && getLeaderGeneration() === entry.claimGen

type SwapTxRunner = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>
const defaultRunTx: SwapTxRunner = (fn) => prisma.$transaction(fn)
let runTx: SwapTxRunner = defaultRunTx

/** Test-only: wrap the swap transaction (e.g. to simulate a lost commit ack). Null restores it. */
export function _setSwapTransactionForTests(fn: SwapTxRunner | null): void {
  runTx = fn ?? defaultRunTx
}

/** Deliberate rollback raised inside the swap transaction (nothing was written). */
class SwapSentinel extends Error {
  constructor(readonly reason: 'source_changed' | 'job_lost' | 'leader_lost') {
    super(reason)
  }
}

/** Collision name in the same container as the preferred output, so the extension never lies. */
function collisionFinalPath(s: SwapInput): string {
  const fallback = path.parse(fallbackFinalOutputPath(s.safeInputPath, s.entry.jobId))
  return path.join(fallback.dir, `${fallback.name}${path.extname(s.preferredFinal)}`)
}

/**
 * Hard-link the temp output to its final name: unlike `rename`, `link` never replaces an existing
 * file. The collision name is tried once; every other error (e.g. no hard-link support) fails closed.
 */
async function publishOutput(s: SwapInput): Promise<{ finalPath: string } | { reason: string }> {
  for (const finalPath of [s.preferredFinal, collisionFinalPath(s)]) {
    try {
      await link(s.tempPath, finalPath)
      return { finalPath }
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      if (code === 'EEXIST') continue
      swapLogger.error({ err, jobId: s.entry.jobId }, 'encode output publish failed')
      return { reason: `publish_${typeof code === 'string' ? code : 'error'}` }
    }
  }
  return { reason: 'output_exists' }
}

/** Drop the temp name of a published output. On failure the runner still owns it and retries. */
async function releaseTemp(s: SwapInput): Promise<void> {
  try {
    await rm(s.tempPath, { force: true })
    s.onRenamed()
  } catch (err) {
    swapLogger.warn({ err, jobId: s.entry.jobId }, 'encode temp unlink failed')
  }
}

/** Machine-readable, path-free error tag for `errorReason` (e.g. Prisma `P2003`). */
function txErrorTag(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  const clean = typeof code === 'string' ? code.replace(/[^A-Za-z0-9]/g, '').slice(0, 16) : ''
  return clean ? `swap_tx_${clean}` : 'swap_tx_error'
}

/**
 * Copy `<src>_thumb.jpg` to the new stem. Both ends are validated: the source must be a safe file
 * inside RECORDINGS_DIR and the destination must be a fresh path (no file / symlink) inside it.
 * Returns the created thumbnail path (for rollback) or null.
 */
async function preserveThumbnail(sourcePath: string, finalPath: string): Promise<string | null> {
  const oldThumb = await resolveSafeThumbnailPath(sourcePath)
  const target = thumbnailPathFor(finalPath)
  if (!oldThumb || !target) return null
  const newThumb = await resolveSafeRecordingDestination(target)
  if (!newThumb || newThumb === oldThumb) return null
  try {
    await copyFile(oldThumb, newThumb, constants.COPYFILE_EXCL)
    return newThumb
  } catch (err) {
    swapLogger.warn({ err }, 'thumbnail copy to encoded output failed')
    return null
  }
}

/** Unlink files this swap created, only when they still resolve to themselves inside RECORDINGS_DIR. */
async function unlinkOwned(paths: Array<string | null>): Promise<void> {
  for (const p of paths) {
    if (!p) continue
    const safe = await resolveSafeRecordingPath(p)
    if (safe === p) await rm(safe, { force: true }).catch(() => {})
  }
}

export type SwapInput = {
  entry: RunningEntry
  deps: EncodeRunnerDeps
  deleteOriginal: boolean
  profileId: string
  sourceDbPath: string
  safeInputPath: string
  tempPath: string
  preferredFinal: string
  originalSizeBytes: number
  encodedSizeBytes: number
  onRenamed: () => void
}

/**
 * The transaction threw something other than a sentinel (lost commit ack, FK violation from a
 * concurrently deleted profile, deadlock, ...). Read the authoritative rows first:
 *  * committed (recording points at our output) -> completed, keep every file;
 *  * rolled back and still ours                  -> unlink our files, fail the job (CAS in settle);
 *  * rolled back but leadership / ownership gone -> unlink our files, leave the rows alone.
 */
async function reconcileFailedSwap(
  s: SwapInput,
  err: unknown,
  finalPath: string,
  owned: Array<string | null>,
  completed: Outcome
): Promise<Outcome> {
  const { entry } = s
  const tag = txErrorTag(err)
  swapLogger.error({ err, jobId: entry.jobId, tag }, 'encode swap transaction failed; reconciling')
  let rec: { filePath: string | null } | null
  let job: { status: string; outputPath: string | null } | null
  try {
    ;[rec, job] = await Promise.all([
      prisma.recording.findUnique({ where: { id: entry.recordingId }, select: { filePath: true } }),
      prisma.encodeJob.findUnique({ where: { id: entry.jobId }, select: { status: true, outputPath: true } })
    ])
  } catch (readErr) {
    // Cannot prove a rollback: keep the output on disk. Failing via the `running` CAS is safe either
    // way (a committed row is `completed` and the CAS no-ops), so the job is never stranded.
    swapLogger.error({ err: readErr, jobId: entry.jobId }, 'encode swap reconciliation read failed')
    return fail('swap_unverified')
  }
  if (rec?.filePath === finalPath || (job?.status === 'completed' && job.outputPath === finalPath)) {
    swapLogger.warn({ jobId: entry.jobId, tag }, 'encode swap committed despite transaction error')
    return completed
  }
  await unlinkOwned(owned)
  if (fencedFor(entry)() && job?.status === 'running') return fail(tag)
  return NOOP
}

export async function commitSwap(s: SwapInput): Promise<Outcome> {
  const { entry } = s
  const fenced = fencedFor(entry)
  return withRecordingMediaLock(entry.recordingId, async () => {
    if (!fenced()) return NOOP
    if (entry.controller.signal.aborted || s.deps.isTombstoned(entry.recordingId)) return ABORTED
    const published = await publishOutput(s)
    if ('reason' in published) return fail(published.reason)
    const { finalPath } = published
    await releaseTemp(s)
    const createdThumb = await preserveThumbnail(s.safeInputPath, finalPath)
    const owned = [finalPath, createdThumb]
    const completed: Outcome = {
      kind: 'completed',
      originalSizeBytes: s.originalSizeBytes,
      encodedSizeBytes: s.encodedSizeBytes
    }
    try {
      await runTx(async (tx) => {
        if (!fenced()) throw new SwapSentinel('leader_lost')
        const rec = await tx.recording.findUnique({
          where: { id: entry.recordingId },
          select: { status: true, filePath: true, originalFilePath: true }
        })
        if (!rec || rec.status !== 'completed' || rec.filePath !== s.sourceDbPath) {
          throw new SwapSentinel('source_changed')
        }
        const plan = planOriginalRetention({
          deleteOriginal: s.deleteOriginal,
          sourcePath: s.safeInputPath,
          prevOriginalPath: rec.originalFilePath,
          finalPath
        })
        const recUpd = await tx.recording.updateMany({
          where: { id: entry.recordingId, status: 'completed', filePath: s.sourceDbPath },
          data: {
            filePath: finalPath,
            sizeBytes: BigInt(s.encodedSizeBytes),
            encodedProfileId: s.profileId,
            originalFilePath: plan.nextOriginalFilePath
          }
        })
        if (recUpd.count === 0) throw new SwapSentinel('source_changed')
        const jobUpd = await tx.encodeJob.updateMany({
          where: { id: entry.jobId, status: 'running' },
          data: {
            status: 'completed',
            progress: 100,
            outputPath: finalPath,
            tempOutputPath: null,
            encodedSizeBytes: BigInt(s.encodedSizeBytes),
            pendingOriginalDeletePaths: plan.pendingDeletes,
            errorReason: null,
            completedAt: new Date()
          }
        })
        if (jobUpd.count === 0) throw new SwapSentinel('job_lost')
        // Fence again right before COMMIT: a leader that lost its lock mid-transaction rolls back.
        if (!fenced()) throw new SwapSentinel('leader_lost')
      })
      return completed
    } catch (err) {
      if (!(err instanceof SwapSentinel)) return reconcileFailedSwap(s, err, finalPath, owned, completed)
      // Deliberate rollback: nothing was written and the source was never touched.
      await unlinkOwned(owned)
      return err.reason === 'source_changed' ? { kind: 'aborted', reason: 'source_changed' } : NOOP
    }
  })
}

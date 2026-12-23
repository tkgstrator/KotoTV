// Atomic auto-encode intent: inserts the post-recording EncodeJob INSIDE the same transaction that
// marks a Recording `completed` (recording-session.commitFinalisation and recording-recovery
// commitCompleted), so a crash can never leave a completed recording without its queued encode.
//
// Raw SQL on purpose:
//  * `ON CONFLICT ... DO NOTHING` against the partial unique index encode_jobs_active_recording_id_idx
//    makes a duplicate a silent no-op. A caught Prisma P2002 would instead leave the PostgreSQL
//    transaction aborted and fail the whole recording completion.
//  * `INSERT ... SELECT FROM encode_profiles` inserts zero rows when the profile was deleted
//    concurrently, instead of raising an FK violation inside the completion transaction.

import { randomUUID } from 'node:crypto'
import type { Prisma } from '@server/generated/prisma/client'
import { env } from '@server/lib/config'

export type AutoEncodeTx = Pick<Prisma.TransactionClient, '$queryRaw'>

export type AutoEncodeInput = {
  recordingId: string
  /** The schedule's encodeProfileId. `null` / `undefined` strictly means NO auto-encode. */
  encodeProfileId: string | null | undefined
}

/**
 * Insert a `pending` EncodeJob (timing + deleteOriginal inherited from the profile, OR-ed with
 * ENCODE_DELETE_ORIGINAL). Returns the new job id, or null when no job was created (no profile,
 * profile vanished, or an active job already exists). Callers must call
 * `notifyEncodeJobEnqueued()` AFTER the transaction commits when a job id is returned.
 */
export async function createAutoEncodeJobInTx(tx: AutoEncodeTx, input: AutoEncodeInput): Promise<string | null> {
  const { recordingId, encodeProfileId } = input
  if (encodeProfileId === null || encodeProfileId === undefined) return null
  const id = randomUUID()
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "encode_jobs" (
      "id", "recording_id", "profile_id", "timing", "status", "progress", "delete_original",
      "created_at", "updated_at"
    )
    SELECT
      ${id}, ${recordingId}, p."id", p."timing", 'pending'::"EncodeJobStatus", 0,
      (p."delete_original" OR ${env.ENCODE_DELETE_ORIGINAL}), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    FROM "encode_profiles" AS p
    WHERE p."id" = ${encodeProfileId}
    ON CONFLICT ("recording_id") WHERE "status" IN ('pending', 'running') DO NOTHING
    RETURNING "id"
  `
  return rows[0]?.id ?? null
}

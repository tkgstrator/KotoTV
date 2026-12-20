// Per-scope playback resume positions & watch history (Phase 2, Feature 1).
//
// Scope invariant: every row pairs a nullable `userId` with `scopeKey = userId ?? '__anonymous__'`
// (DB CHECK recording_playbacks_scope_key_chk). The anonymous scope exists only for
// AUTH_MODE=disabled; no synthetic User row is ever created (AUTH_MODE=auto zero-user detection).
//
// Write path is a single atomic `INSERT ... ON CONFLICT DO UPDATE ... WHERE` so concurrent PATCHes
// never lose the monotonic `clientUpdatedAtMs` guard, and a recording deleted mid-request surfaces
// as a foreign-key violation (mapped to 404) instead of a 500.

import { randomUUID } from 'node:crypto'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import type { PlaybackRow, RecordingRow } from '@server/routes/recordings-helpers'
import type { PatchRecordingPlayback, RecordingHistoryQuery } from '@server/schemas/recording.dto'
import type { AuthContextValue } from '@server/services/auth-service'

export const ANONYMOUS_SCOPE_KEY = '__anonymous__'
/** Playback at or beyond this fraction of the duration auto-completes (completed recordings only). */
export const AUTO_COMPLETE_RATIO = 0.95

export type PlaybackScope = { userId: string | null; scopeKey: string }

/**
 * The caller's playback scope, or null when there is none (no auth context while auth is enforced;
 * the auth middleware normally rejects those requests before they get here).
 */
export function resolvePlaybackScope(auth: AuthContextValue | null): PlaybackScope | null {
  if (auth) return { userId: auth.user.id, scopeKey: auth.user.id }
  if (env.AUTH_MODE === 'disabled') return { userId: null, scopeKey: ANONYMOUS_SCOPE_KEY }
  return null
}

export class PlaybackError extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string
  ) {
    super(message)
    this.name = 'PlaybackError'
  }
}

type RecordingFacts = { status: string; durationSec: number | null }

export type ResolvedPlaybackWrite = { positionSec: number; durationSec: number | null; completed: boolean }

/**
 * Status-aware clamp / completion rules (pure).
 * - `recording` (chase playback of a growing file): never clamp to a client duration, never complete.
 * - otherwise: authoritative duration (`> 0`) wins over the client's; auto-complete at 95% unless
 *   the client sent an explicit `completed`.
 */
export function resolvePlaybackWrite(recording: RecordingFacts, body: PatchRecordingPlayback): ResolvedPlaybackWrite {
  if (recording.status === 'recording') {
    return { positionSec: body.positionSec, durationSec: null, completed: false }
  }
  const authDuration = recording.durationSec !== null && recording.durationSec > 0 ? recording.durationSec : null
  const clientDuration =
    body.durationSec !== undefined && body.durationSec !== null && body.durationSec > 0 ? body.durationSec : null
  const durationSec = authDuration ?? clientDuration
  const positionSec = durationSec !== null ? Math.min(body.positionSec, durationSec) : body.positionSec
  const completed =
    body.completed !== undefined
      ? body.completed
      : durationSec !== null && positionSec >= durationSec * AUTO_COMPLETE_RATIO
  return { positionSec, durationSec, completed }
}

type RawPlaybackRow = {
  recording_id: string
  position_sec: number
  duration_sec: number | null
  completed: boolean
  updated_at: Date
}

const PLAYBACK_SELECT = {
  recordingId: true,
  positionSec: true,
  durationSec: true,
  completed: true,
  updatedAt: true
} as const

function fromRaw(row: RawPlaybackRow): PlaybackRow {
  return {
    recordingId: row.recording_id,
    positionSec: Number(row.position_sec),
    durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
    completed: row.completed,
    updatedAt: row.updated_at
  }
}

/** PostgreSQL 23503 / Prisma P2003, however deeply the driver adapter wraps it. */
export function isForeignKeyViolation(err: unknown): boolean {
  const seen = new Set<unknown>()
  const visit = (e: unknown, depth: number): boolean => {
    if (!e || typeof e !== 'object' || depth > 6 || seen.has(e)) return false
    seen.add(e)
    const o = e as Record<string, unknown>
    for (const key of ['code', 'originalCode', 'kind']) {
      const v = o[key]
      if (v === 'P2003' || v === '23503' || v === 'ForeignKeyConstraintViolation') return true
    }
    return visit(o.meta, depth + 1) || visit(o.cause, depth + 1) || visit(o.driverAdapterError, depth + 1)
  }
  return visit(err, 0)
}

/**
 * Upsert the caller's resume position. Returns the authoritative stored row (the existing one when
 * the update was skipped as stale by `clientUpdatedAtMs`). Throws PlaybackError 404 / 409.
 */
export async function upsertRecordingPlayback(
  scope: PlaybackScope,
  recordingId: string,
  body: PatchRecordingPlayback
): Promise<PlaybackRow> {
  const recording = await prisma.recording.findUnique({
    where: { id: recordingId },
    select: { status: true, durationSec: true }
  })
  if (!recording) throw new PlaybackError(404, 'recording not found')
  if (recording.status === 'failed') throw new PlaybackError(409, 'cannot track playback of a failed recording')

  const write = resolvePlaybackWrite(recording, body)
  const clientMs = body.clientUpdatedAtMs !== undefined ? BigInt(body.clientUpdatedAtMs) : null
  let rows: RawPlaybackRow[]
  try {
    rows = await prisma.$queryRaw<RawPlaybackRow[]>`
      INSERT INTO "recording_playbacks" AS rp (
        "id", "recording_id", "user_id", "scope_key", "position_sec", "duration_sec", "completed",
        "client_updated_at_ms", "created_at", "updated_at"
      ) VALUES (
        ${randomUUID()}, ${recordingId}, ${scope.userId}, ${scope.scopeKey}, ${write.positionSec},
        ${write.durationSec}::double precision, ${write.completed}, ${clientMs}::bigint,
        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
      ON CONFLICT ("recording_id", "scope_key") DO UPDATE SET
        "position_sec" = EXCLUDED."position_sec",
        "duration_sec" = EXCLUDED."duration_sec",
        "completed" = EXCLUDED."completed",
        "client_updated_at_ms" = EXCLUDED."client_updated_at_ms",
        "updated_at" = CURRENT_TIMESTAMP
      WHERE EXCLUDED."client_updated_at_ms" IS NULL
        OR rp."client_updated_at_ms" IS NULL
        OR EXCLUDED."client_updated_at_ms" >= rp."client_updated_at_ms"
      RETURNING "recording_id", "position_sec", "duration_sec", "completed", "updated_at"
    `
  } catch (err) {
    if (isForeignKeyViolation(err)) throw new PlaybackError(404, 'recording not found')
    throw err
  }
  const written = rows[0]
  if (written) return fromRaw(written)
  // Stale (out-of-order) update: keep and return the newer stored position.
  const existing = await loadPlayback(scope, recordingId)
  if (!existing) throw new PlaybackError(404, 'recording not found')
  return existing
}

/** Forget the caller's resume position (idempotent). */
export async function deleteRecordingPlayback(scope: PlaybackScope, recordingId: string): Promise<void> {
  await prisma.recordingPlayback.deleteMany({ where: { recordingId, scopeKey: scope.scopeKey } })
}

export async function loadPlayback(scope: PlaybackScope, recordingId: string): Promise<PlaybackRow | null> {
  return prisma.recordingPlayback.findUnique({
    where: { recordingId_scopeKey: { recordingId, scopeKey: scope.scopeKey } },
    select: PLAYBACK_SELECT
  })
}

/** Batch lookup (one query, zero N+1) for list endpoints. Missing ids have no entry. */
export async function loadPlaybackMap(
  scope: PlaybackScope,
  recordingIds: readonly string[]
): Promise<Map<string, PlaybackRow>> {
  const map = new Map<string, PlaybackRow>()
  if (recordingIds.length === 0) return map
  const rows = await prisma.recordingPlayback.findMany({
    where: { scopeKey: scope.scopeKey, recordingId: { in: [...new Set(recordingIds)] } },
    select: PLAYBACK_SELECT
  })
  for (const row of rows) map.set(row.recordingId, row)
  return map
}

export type PlaybackHistoryPage = { items: Array<{ recording: RecordingRow; playback: PlaybackRow }>; total: number }

/** Most recently watched first, with `id DESC` as a deterministic tie-breaker for stable paging. */
export async function listPlaybackHistory(
  scope: PlaybackScope,
  query: RecordingHistoryQuery
): Promise<PlaybackHistoryPage> {
  const where = {
    scopeKey: scope.scopeKey,
    ...(query.filter === 'in_progress'
      ? { completed: false, positionSec: { gt: 0 } }
      : query.filter === 'completed'
        ? { completed: true }
        : {})
  }
  const [rows, total] = await prisma.$transaction([
    prisma.recordingPlayback.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip: query.offset,
      take: query.limit,
      select: { ...PLAYBACK_SELECT, recording: true }
    }),
    prisma.recordingPlayback.count({ where })
  ])
  return {
    items: rows.map(({ recording, ...playback }) => ({ recording, playback })),
    total
  }
}

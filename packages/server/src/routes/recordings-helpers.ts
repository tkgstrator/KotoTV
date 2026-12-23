// Serialization, RBAC and atomic manual-schedule admission for routes/recordings.ts.
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import type { Recording, RecordingPlayback, RecordingSchedule } from '@server/schemas/recording.dto'
import { RecordingScheduleSchema } from '@server/schemas/recording.dto'
import type { AuthContextValue } from '@server/services/auth-service'
import { mirakcClient } from '@server/services/mirakc-client'
import type { ConflictCandidate } from '@server/services/recording-types'
import { selectNonConflictingSchedulesByTuner, toConflictCandidate } from '@server/services/tuner-conflict'
import { emitWebhook } from '@server/services/webhook-bus'
import { HTTPException } from 'hono/http-exception'

/** Margins beyond this are treated as a custom window rather than "program + margin". */
const MAX_TRACKED_MARGIN_SEC = 3600
const PROSPECTIVE_ID = '__prospective__'

type ScheduleRow = {
  id: string
  channelId: string
  programId: string
  title: string
  startAt: Date
  endAt: Date
  status: string
  ruleId: string | null
  encodeProfileId: string | null
  failureReason: string | null
  createdAt: Date
  updatedAt: Date
}

export function serializeSchedule(row: ScheduleRow): RecordingSchedule {
  return RecordingScheduleSchema.parse({
    id: row.id,
    channelId: row.channelId,
    programId: row.programId,
    title: row.title,
    startAt: row.startAt.toISOString(),
    endAt: row.endAt.toISOString(),
    status: row.status,
    ruleId: row.ruleId,
    encodeProfileId: row.encodeProfileId,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  })
}

/** Minimal RecordingPlayback DB row shape needed for serialization (Phase 2). */
export type PlaybackRow = {
  recordingId: string
  positionSec: number
  durationSec: number | null
  completed: boolean
  updatedAt: Date
}

export function serializePlayback(row: PlaybackRow): RecordingPlayback {
  return {
    recordingId: row.recordingId,
    positionSec: Math.max(0, row.positionSec),
    // Normalize 0 / negative durations to null (unknown).
    durationSec: row.durationSec !== null && row.durationSec > 0 ? row.durationSec : null,
    completed: row.completed,
    updatedAt: row.updatedAt.toISOString()
  }
}

export type RecordingRow = {
  id: string
  scheduleId: string
  channelId: string
  title: string
  startedAt: Date
  endedAt: Date | null
  filePath: string | null
  sizeBytes: bigint | null
  durationSec: number | null
  thumbnailUrl: string | null
  status: string
  protected: boolean
  isPartial: boolean
  warningReason: string | null
  createdAt: Date
  updatedAt: Date
  /* Phase 2 columns are optional so narrow `select`s keep compiling; they default to 0 / null. */
  dropCount?: number
  errorCount?: number
  scrambleCount?: number
  encodedProfileId?: string | null
}

/**
 * Serialize a Recording row. `playback === undefined` omits the key (caller did not request it);
 * `null` reports "no saved position" explicitly. Internal paths (tempFilePath, originalFilePath)
 * are never exposed.
 */
export function serializeRecording(row: RecordingRow, playback?: PlaybackRow | null): Recording {
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    channelId: row.channelId,
    title: row.title,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    filePath: row.filePath,
    sizeBytes: row.sizeBytes !== null ? Number(row.sizeBytes) : null,
    durationSec: row.durationSec,
    thumbnailUrl: row.thumbnailUrl,
    status: row.status as Recording['status'],
    protected: row.protected,
    isPartial: row.isPartial,
    warningReason: row.warningReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    dropCount: row.dropCount ?? 0,
    errorCount: row.errorCount ?? 0,
    scrambleCount: row.scrambleCount ?? 0,
    encodedProfileId: row.encodedProfileId ?? null,
    ...(playback !== undefined ? { playback: playback ? serializePlayback(playback) : null } : {})
  }
}

/** True when the caller may bypass ownership checks (admin, or auth disabled). */
export function isPrivileged(auth: AuthContextValue | null): boolean {
  return env.AUTH_MODE === 'disabled' || !auth || auth.user.role === 'admin'
}

/**
 * RBAC: admins may manage anything; members only what they (or their rules) created.
 * Legacy rows with `createdByUserId === null` are admin-only.
 */
export function assertCanManage(auth: AuthContextValue | null, createdByUserId: string | null, what: string): void {
  if (isPrivileged(auth)) return
  if (createdByUserId === null || createdByUserId !== auth?.user.id) {
    throw new HTTPException(403, { message: `cannot modify another user's ${what}` })
  }
}

export type ManualWindow = { marginStartSec: number; marginEndSec: number; customTime: boolean }

/**
 * Derive margins when the requested window is "EPG program + small margins" so EPG shifts can be
 * tracked; any other window (or no EPG row) is pinned as `customTime`.
 */
export function deriveManualWindow(
  program: { channelId: string; startAt: Date; endAt: Date } | null,
  channelId: string,
  startAt: Date,
  endAt: Date
): ManualWindow {
  if (program && program.channelId === channelId) {
    const marginStartSec = Math.round((program.startAt.getTime() - startAt.getTime()) / 1000)
    const marginEndSec = Math.round((endAt.getTime() - program.endAt.getTime()) / 1000)
    const tracked =
      marginStartSec >= 0 &&
      marginEndSec >= 0 &&
      marginStartSec <= MAX_TRACKED_MARGIN_SEC &&
      marginEndSec <= MAX_TRACKED_MARGIN_SEC
    if (tracked) return { marginStartSec, marginEndSec, customTime: false }
  }
  return { marginStartSec: 0, marginEndSec: 0, customTime: true }
}

export type ManualScheduleInput = {
  channelId: string
  programId: string
  title: string
  startAt: Date
  endAt: Date
  encodeProfileId?: string | null | undefined
  createdByUserId: string | null
}

/**
 * Pure dry-run admission: which existing pending rule schedules must be demoted to admit the new
 * manual schedule. Throws 409 when the new schedule itself loses (an incumbent manual schedule or
 * an active recording holds the tuner). Returns `null` when tuner inventory is unavailable.
 */
async function planAdmission(input: ManualScheduleInput): Promise<string[] | null> {
  const inv = await mirakcClient.getTunerInventory()
  if (!inv) return null
  const channelMeta = await mirakcClient.getChannelMuxMap()
  const active = await prisma.recordingSchedule.findMany({
    where: { status: { in: ['pending', 'recording'] }, endAt: { gt: new Date() } },
    include: { rule: { select: { priority: true } } }
  })
  const prospective: ConflictCandidate = toConflictCandidate(
    { ...input, id: PROSPECTIVE_ID, createdAt: new Date(), isManual: true, status: 'pending' },
    channelMeta
  )
  const candidates = [
    ...active.map((s) => toConflictCandidate({ ...s, rulePriority: s.rule?.priority ?? 0 }, channelMeta)),
    prospective
  ]
  const failed = new Set(selectNonConflictingSchedulesByTuner(candidates, inv.tuners))
  if (failed.has(PROSPECTIVE_ID)) {
    throw new HTTPException(409, { message: 'tuner conflict with existing manual or active recording' })
  }
  return active.filter((s) => failed.has(s.id) && s.status === 'pending' && !s.isManual).map((s) => s.id)
}

/**
 * Admit a manual schedule: duplicate check, margin derivation, dry-run tuner feasibility, then a
 * single transaction creating the schedule and demoting displaced rule schedules.
 * MUST run inside `withRuleMatcherLock`.
 */
class AdmissionStateChangedError extends Error {}

export async function admitManualSchedule(input: ManualScheduleInput) {
  const program = await prisma.program.findUnique({
    where: { id: input.programId },
    select: { channelId: true, startAt: true, endAt: true }
  })
  const window = deriveManualWindow(program, input.channelId, input.startAt, input.endAt)

  for (let attempt = 0; attempt < 3; attempt++) {
    const duplicate = await prisma.recordingSchedule.findFirst({
      where: { programId: input.programId, status: { in: ['pending', 'recording'] } },
      select: { id: true }
    })
    if (duplicate) throw new HTTPException(409, { message: 'schedule already exists' })

    const demoteIds = (await planAdmission(input)) ?? []
    try {
      const result = await prisma.$transaction(async (tx) => {
        const demoted = demoteIds.length
          ? await tx.recordingSchedule.updateManyAndReturn({
              where: { id: { in: demoteIds }, status: 'pending' },
              data: { status: 'failed', failureReason: 'tuner_conflict' },
              select: { id: true, channelId: true, title: true, startAt: true }
            })
          : []
        if (demoted.length !== demoteIds.length) throw new AdmissionStateChangedError()
        const row = await tx.recordingSchedule.create({
          data: {
            channelId: input.channelId,
            programId: input.programId,
            title: input.title,
            startAt: input.startAt,
            endAt: input.endAt,
            isManual: true,
            createdByUserId: input.createdByUserId,
            ...window,
            ...(input.encodeProfileId !== undefined ? { encodeProfileId: input.encodeProfileId } : {})
          }
        })
        return { row, demoted }
      })
      emitDemotionWebhook(result.demoted)
      return { row: result.row, demotedIds: result.demoted.map((d) => d.id) }
    } catch (err) {
      if (err instanceof AdmissionStateChangedError) continue
      const code = (err as { code?: string }).code
      if (code === 'P2002') throw new HTTPException(409, { message: 'schedule already exists' })
      if (code === 'P2003') throw new HTTPException(400, { message: 'referenced encodeProfileId does not exist' })
      throw err
    }
  }
  throw new HTTPException(409, { message: 'tuner conflict with active recording state change' })
}

/** Announce rule schedules displaced by a manual admission (after commit only). */
function emitDemotionWebhook(demoted: Array<{ id: string; channelId: string; title: string; startAt: Date }>): void {
  if (demoted.length === 0) return
  emitWebhook({
    event: 'tuner_conflict',
    data: {
      cause: 'manual_admission',
      demoted: demoted.map((d) => ({
        scheduleId: d.id,
        channelId: d.channelId,
        title: d.title,
        startAt: d.startAt.toISOString()
      }))
    }
  })
}

/** MIME type for a recording file served by GET /api/recordings/:id/file. */
export function recordingContentType(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'mp4':
      return 'video/mp4'
    case 'mkv':
      return 'video/x-matroska'
    default:
      return 'video/mp2t'
  }
}

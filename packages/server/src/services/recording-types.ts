/**
 * Shared cross-track recording/scheduling types (frozen contract for Phase 1).
 * Type-only module: must never import runtime code.
 */

export type TunerChannelType = 'GR' | 'BS' | 'CS' | 'SKY'

/** Minimal schedule shape needed to (re)arm a recording timer. */
export type SchedulableRecord = {
  id: string
  channelId: string
  title: string
  startAt: Date
  endAt: Date
  ruleId: string | null
  encodeProfileId: string | null
  /** Pre-roll applied to the recorded window (seconds). Optional for callers that predate Phase 1. */
  marginStartSec?: number
  /** Post-roll applied to the recorded window (seconds). */
  marginEndSec?: number
  /** True when the user chose the window explicitly; EPG sync must never overwrite it. */
  customTime?: boolean
}

export type DeleteRecordingResult = 'deleted' | 'not_found' | 'protected' | 'in_progress'

export type ExtendRecordingResult =
  | { ok: true; effectiveEndAt: Date; changed: boolean }
  | { ok: false; reason: 'not_active' | 'stopping' }

export type ConflictResolutionResult = {
  skipped: boolean
  failedIds: string[]
  reactivatedIds: string[]
}

export type ConflictCandidate = {
  id: string
  startAt: Date
  endAt: Date
  createdAt?: Date
  priority: number
  isManual: boolean
  isRecording?: boolean
  channelType?: TunerChannelType | 'UNKNOWN'
  muxKey?: string
}

export type TunerSpec = {
  types: ReadonlyArray<TunerChannelType>
}

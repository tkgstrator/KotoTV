/**
 * Shared cross-track recording/scheduling types (Phase 1 contract + additive Phase 2 contracts).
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

// ---------------------------------------------------------------------------
// Phase 2 shared contracts (type-only; runtime registries live in *-hooks.ts / webhook-bus.ts)
// ---------------------------------------------------------------------------

/** Cumulative inline MPEG-TS diagnostics (each counter clamped to INT32_MAX). */
export type TsPacketStats = { dropCount: number; errorCount: number; scrambleCount: number }

export type DualMonoMode = 'both' | 'main' | 'sub'

/** Audio variant selection. `(0, 'both')` is the default and keeps Phase 1 cache paths. */
export type AudioSelection = { audioTrackIndex: number; dualMonoMode: DualMonoMode }

export type EncodeJobStatusValue = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'

export type WebhookEventName =
  | 'recording_started'
  | 'recording_completed'
  | 'recording_failed'
  | 'tuner_conflict'
  | 'disk_low'
  | 'encode_completed'
  | 'encode_failed'

type RecordingRef = { recordingId: string | null; scheduleId: string; channelId: string; title: string }

export type WebhookEventDataMap = {
  recording_started: RecordingRef & { startedAt: string; endAt: string }
  recording_completed: RecordingRef &
    TsPacketStats & {
      startedAt: string
      endedAt: string
      durationSec: number | null
      sizeBytes: number | null
      isPartial: boolean
      warningReason: string | null
    }
  /** Never emitted for `user_stop`. */
  recording_failed: RecordingRef & { reason: string | null }
  tuner_conflict: {
    cause: 'manual_admission' | 'rule_matcher' | 'epg_shift'
    demoted: Array<{ scheduleId: string; channelId: string; title: string; startAt: string }>
  }
  /** Rate-limited by the notifier (1 / 15 min per `dir`). */
  disk_low: { dir: string; freeBytes: number; requiredBytes: number }
  encode_completed: {
    jobId: string
    recordingId: string
    title: string
    profileId: string | null
    profileName: string | null
    originalSizeBytes: number | null
    encodedSizeBytes: number | null
  }
  encode_failed: {
    jobId: string
    recordingId: string
    title: string
    profileId: string | null
    profileName: string | null
    errorReason: string
  }
}

/** Event as published on webhook-bus. `timestamp` (ISO 8601) is filled in by the bus when omitted. */
export type WebhookEvent = {
  [K in WebhookEventName]: { event: K; data: WebhookEventDataMap[K]; timestamp?: string }
}[WebhookEventName]

/** Event as delivered to sinks (timestamp always present). */
export type DeliveredWebhookEvent = WebhookEvent & { timestamp: string }

/** Encode queue entry points callable without importing encode-queue (bound by startEncodeQueue). */
export type EncodeHooks = {
  /** Wake the queue after a job row was inserted (e.g. inside a recording completion transaction). */
  notifyJobEnqueued: () => void
  /** Tombstone, cancel pending and abort + await running jobs for a recording (recording deletion). */
  cancelForRecording: (recordingId: string) => Promise<void>
  /** Live / recording / VOD / chase / benchmark activity changed: re-evaluate idle gating & preemption. */
  notifyActivityChanged: () => void
}

/** Stream-manager entry points callable without importing stream-manager (bound by stream-manager). */
export type StreamHooks = {
  /** True while any lease / transcode / pending boot / pending revival references the recording. */
  hasActiveRecordingLeases: (recordingId: string) => boolean
  activeLiveCount: () => number
  /** Running VOD + chase transcodes (incl. pending boots); completed cache hits excluded. */
  activeVodTranscodeCount: () => number
  /** Subscribe to "last lease for recordingId detached". Returns an idempotent unsubscribe. */
  onRecordingLeasesDrained: (listener: (recordingId: string) => void) => () => void
  /** Kill sessions + remove every VOD/chase cache variant for the recording (under the admission barrier). */
  invalidateRecordingCache: (recordingId: string) => Promise<void>
  /**
   * Under the per-recording admission barrier: when no lease is active, invalidate caches, run
   * `onIdle` (e.g. unlink original files) and resolve true; otherwise resolve false untouched.
   */
  invalidateRecordingCacheIfIdle: (recordingId: string, onIdle: () => Promise<void>) => Promise<boolean>
}

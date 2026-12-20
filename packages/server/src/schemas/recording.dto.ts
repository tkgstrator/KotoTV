import { z } from 'zod'

export const ScheduleStatusSchema = z.enum(['pending', 'recording', 'completed', 'failed', 'cancelled'])
export const RecordingStatusSchema = z.enum(['recording', 'completed', 'failed'])

export const RecordingScheduleSchema = z.object({
  id: z.string().uuid(),
  channelId: z.string(),
  programId: z.string(),
  title: z.string(),
  startAt: z.string().datetime(),
  endAt: z.string().datetime(),
  status: ScheduleStatusSchema,
  ruleId: z.string().uuid().nullable(),
  encodeProfileId: z.string().uuid().nullable(),
  failureReason: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
})

/** Per-scope resume position (Phase 2). `durationSec` is null when unknown (0 is normalized to null). */
export const RecordingPlaybackSchema = z.object({
  recordingId: z.string().uuid(),
  positionSec: z.number().min(0),
  durationSec: z.number().positive().nullable(),
  completed: z.boolean(),
  updatedAt: z.string().datetime()
})

export const RecordingSchema = z.object({
  id: z.string().uuid(),
  scheduleId: z.string().uuid(),
  channelId: z.string(),
  title: z.string(),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable(),
  filePath: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  durationSec: z.number().nullable(),
  thumbnailUrl: z.string().nullable(),
  status: RecordingStatusSchema,
  /* Additive (Phase 1): older clients ignore unknown keys. */
  protected: z.boolean(),
  isPartial: z.boolean(),
  warningReason: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  /* Additive (Phase 2): inline MPEG-TS packet diagnostics. */
  dropCount: z.number().int().nonnegative().default(0),
  errorCount: z.number().int().nonnegative().default(0),
  scrambleCount: z.number().int().nonnegative().default(0),
  /* Additive (Phase 2): set once a post-recording encode replaced the media file. */
  encodedProfileId: z.string().uuid().nullable().optional(),
  /* Additive (Phase 2): caller-scoped resume position; omitted when not requested/available. */
  playback: RecordingPlaybackSchema.nullable().optional()
})

export const PatchRecordingPlaybackSchema = z.object({
  positionSec: z.number().finite().min(0).max(172800),
  durationSec: z.number().finite().positive().max(172800).nullable().optional(),
  completed: z.boolean().optional(),
  /* Optional monotonic client clock (epoch ms); stale updates are ignored server-side. */
  clientUpdatedAtMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
})

export const RecordingHistoryQuerySchema = z.object({
  filter: z.enum(['all', 'in_progress', 'completed']).optional().default('all'),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
})

export const RecordingHistoryItemSchema = z.object({
  recording: RecordingSchema,
  playback: RecordingPlaybackSchema
})

export const RecordingHistoryResponseSchema = z.object({
  items: z.array(RecordingHistoryItemSchema),
  total: z.number().int().nonnegative()
})

export const AudioTrackSchema = z.object({
  /* Audio-relative index (the `N` in `-map 0:a:N`). */
  index: z.number().int().min(0),
  /* Absolute ffprobe stream index. */
  streamIndex: z.number().int().min(0),
  codec: z.string(),
  language: z.string().nullable(),
  title: z.string().nullable(),
  channels: z.number().int().min(0),
  channelLayout: z.string().nullable(),
  isDualMono: z.boolean()
})

export const RecordingTracksResponseSchema = z.object({
  recordingId: z.string().uuid(),
  tracks: z.array(AudioTrackSchema)
})

export const PatchRecordingSchema = z.object({
  protected: z.boolean()
})

export const CreateRecordingScheduleSchema = z
  .object({
    channelId: z.string().regex(/^\d{1,15}$/, 'channelId must be numeric'),
    programId: z.string().trim().min(1).max(100),
    title: z.string().trim().min(1).max(200),
    startAt: z.string().datetime(),
    endAt: z.string().datetime(),
    encodeProfileId: z.string().uuid().nullable().optional()
  })
  .refine((v) => new Date(v.endAt) > new Date(v.startAt), { message: 'endAt must be after startAt' })
  .refine((v) => new Date(v.endAt).getTime() - new Date(v.startAt).getTime() <= 24 * 60 * 60 * 1000, {
    message: 'recording duration cannot exceed 24 hours'
  })

export const RecordingListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
  /* Phase 2: playback is attached by default when a scope is available; 'false' opts out. */
  includePlayback: z.enum(['true', 'false']).optional()
})

export const RecordingListResponseSchema = z.object({
  schedules: z.array(RecordingScheduleSchema),
  recordings: z.array(RecordingSchema)
})

export const RecordingEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('status-changed'),
    recordingId: z.string().uuid(),
    status: RecordingStatusSchema
  }),
  z.object({
    type: z.literal('thumbnail-ready'),
    recordingId: z.string().uuid(),
    thumbnailUrl: z.string()
  }),
  z.object({
    type: z.literal('schedule-updated'),
    scheduleId: z.string().uuid(),
    status: ScheduleStatusSchema
  }),
  z.object({
    type: z.literal('rule-matched'),
    ruleId: z.string().uuid(),
    createdCount: z.number().int().nonnegative()
  }),
  z.object({
    type: z.literal('epg-synced'),
    upserted: z.number().int().nonnegative(),
    deleted: z.number().int().nonnegative()
  }),
  z.object({
    type: z.literal('recording-updated'),
    recordingId: z.string().uuid()
  }),
  z.object({
    type: z.literal('recording-deleted'),
    recordingId: z.string().uuid()
  }),
  z.object({
    type: z.literal('encode-job-updated'),
    jobId: z.string().uuid(),
    recordingId: z.string().uuid(),
    status: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']),
    progress: z.number().min(0).max(100)
  })
])

export type ScheduleStatus = z.infer<typeof ScheduleStatusSchema>
export type RecordingStatus = z.infer<typeof RecordingStatusSchema>
export type RecordingSchedule = z.infer<typeof RecordingScheduleSchema>
export type Recording = z.infer<typeof RecordingSchema>
export type PatchRecording = z.infer<typeof PatchRecordingSchema>
export type CreateRecordingSchedule = z.infer<typeof CreateRecordingScheduleSchema>
export type RecordingListResponse = z.infer<typeof RecordingListResponseSchema>
export type RecordingEvent = z.infer<typeof RecordingEventSchema>
export type RecordingPlayback = z.infer<typeof RecordingPlaybackSchema>
export type PatchRecordingPlayback = z.infer<typeof PatchRecordingPlaybackSchema>
export type RecordingHistoryQuery = z.infer<typeof RecordingHistoryQuerySchema>
export type RecordingHistoryItem = z.infer<typeof RecordingHistoryItemSchema>
export type RecordingHistoryResponse = z.infer<typeof RecordingHistoryResponseSchema>
export type AudioTrack = z.infer<typeof AudioTrackSchema>
export type RecordingTracksResponse = z.infer<typeof RecordingTracksResponseSchema>

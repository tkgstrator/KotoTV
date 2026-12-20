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
  updatedAt: z.string().datetime()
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
  offset: z.coerce.number().int().min(0).optional()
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

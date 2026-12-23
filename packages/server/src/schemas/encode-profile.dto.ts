import {
  type RuleEncodeCodec,
  RuleEncodeCodecSchema,
  RuleEncodeQualitySchema,
  RuleEncodeTimingSchema
} from '@server/schemas/recording-rule.dto'
import { z } from 'zod'

export const HwAccelTypeSchema = z.enum(['cpu', 'nvenc', 'qsv', 'vaapi', 'amf'])
export const RateControlSchema = z.enum(['cbr', 'vbr', 'cqp'])
export const EncodeModeSchema = z.enum(['simple', 'advanced'])
export const ResolutionSchema = z.enum(['hd1080', 'hd720', 'sd480'])

export const EncodeProfileSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(100),
  mode: EncodeModeSchema,
  codec: RuleEncodeCodecSchema,
  quality: RuleEncodeQualitySchema,
  timing: RuleEncodeTimingSchema,
  hwAccel: HwAccelTypeSchema,
  rateControl: RateControlSchema,
  bitrateKbps: z.number().int().min(500).max(80000),
  qpValue: z.number().int().min(0).max(51),
  isDefault: z.boolean(),
  keepOriginalResolution: z.boolean(),
  resolution: ResolutionSchema,
  /* Additive (Phase 2): delete the original media after a successful post-recording encode. */
  deleteOriginal: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
})

/** AMF has no VP9 encoder (`vp9_amf` does not exist in FFmpeg); every other combination is valid. */
export function isSupportedEncoderCombo(hwAccel: z.infer<typeof HwAccelTypeSchema>, codec: RuleEncodeCodec): boolean {
  return !(hwAccel === 'amf' && codec === 'vp9')
}

export const UNSUPPORTED_ENCODER_COMBO_MESSAGE = 'AMF hardware acceleration does not support VP9 codec'

/* Plain ZodObject (no refinement) so .partial() / .omit() stay available for derived schemas. */
const CreateEncodeProfileBaseSchema = EncodeProfileSchema.omit({
  id: true,
  createdAt: true,
  updatedAt: true
}).extend({
  mode: EncodeModeSchema.default('simple'),
  codec: RuleEncodeCodecSchema.default('avc'),
  quality: RuleEncodeQualitySchema.default('medium'),
  timing: RuleEncodeTimingSchema.default('immediate'),
  hwAccel: HwAccelTypeSchema.default('cpu'),
  rateControl: RateControlSchema.default('vbr'),
  bitrateKbps: z.number().int().min(500).max(80000).default(4000),
  qpValue: z.number().int().min(0).max(51).default(23),
  isDefault: z.boolean().default(false),
  keepOriginalResolution: z.boolean().default(true),
  resolution: ResolutionSchema.default('hd720'),
  deleteOriginal: z.boolean().default(false)
})

export const CreateEncodeProfileSchema = CreateEncodeProfileBaseSchema.refine(
  (d) => isSupportedEncoderCombo(d.hwAccel, d.codec),
  { message: UNSUPPORTED_ENCODER_COMBO_MESSAGE, path: ['codec'] }
)

/* Partial bodies are re-validated against the stored row in the PATCH route. */
export const UpdateEncodeProfileSchema = CreateEncodeProfileBaseSchema.partial().refine(
  (d) => !(d.hwAccel === 'amf' && d.codec === 'vp9'),
  { message: UNSUPPORTED_ENCODER_COMBO_MESSAGE, path: ['codec'] }
)

export const BenchmarkRequestSchema = CreateEncodeProfileBaseSchema.omit({
  name: true,
  isDefault: true,
  deleteOriginal: true
}).extend({
  codec: z.enum(['avc', 'hevc']).default('avc'),
  profileId: z.string().uuid().optional()
})

export const BenchmarkResponseSchema = z.object({
  ok: z.boolean(),
  fps: z.number(),
  wallSeconds: z.number(),
  reason: z.string().optional()
})

export const BenchmarkLogSchema = z.object({
  id: z.string().uuid(),
  createdAt: z.string(),
  profileId: z.string().uuid().nullable(),
  profileName: z.string().nullable(),
  codec: RuleEncodeCodecSchema,
  hwAccel: HwAccelTypeSchema,
  rateControl: RateControlSchema,
  bitrateKbps: z.number().int(),
  qpValue: z.number().int(),
  keepOriginalResolution: z.boolean(),
  resolution: ResolutionSchema,
  ok: z.boolean(),
  fps: z.number(),
  wallSeconds: z.number(),
  reason: z.string().nullable()
})

export const BenchmarkHistoryResponseSchema = z.object({
  items: z.array(BenchmarkLogSchema)
})

// ---------------------------------------------------------------------------
// Post-recording encode jobs (Phase 2)
// ---------------------------------------------------------------------------

export const EncodeJobStatusSchema = z.enum(['pending', 'running', 'completed', 'failed', 'cancelled'])

/* Internal paths (tempOutputPath, pendingOriginalDeletePaths) are never exposed. */
export const EncodeJobSchema = z.object({
  id: z.string().uuid(),
  recordingId: z.string().uuid(),
  recordingTitle: z.string().nullable(),
  profileId: z.string().uuid().nullable(),
  profileName: z.string().nullable(),
  timing: RuleEncodeTimingSchema,
  status: EncodeJobStatusSchema,
  /* Percent (0..100). */
  progress: z.number().min(0).max(100),
  deleteOriginal: z.boolean(),
  originalSizeBytes: z.number().nullable(),
  encodedSizeBytes: z.number().nullable(),
  errorReason: z.string().nullable(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
})

/* Body of POST /api/recordings/:id/encode (an empty body selects the default profile). */
export const CreateEncodeJobSchema = z.object({
  profileId: z.string().uuid().optional(),
  deleteOriginal: z.boolean().optional(),
  timing: RuleEncodeTimingSchema.optional()
})

export const EncodeJobListQuerySchema = z.object({
  status: EncodeJobStatusSchema.optional(),
  recordingId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0)
})

export const EncodeJobListResponseSchema = z.object({
  jobs: z.array(EncodeJobSchema),
  total: z.number().int().nonnegative()
})

export type HwAccelType = z.infer<typeof HwAccelTypeSchema>
export type RateControl = z.infer<typeof RateControlSchema>
export type EncodeMode = z.infer<typeof EncodeModeSchema>
export type Resolution = z.infer<typeof ResolutionSchema>
export type EncodeProfile = z.infer<typeof EncodeProfileSchema>
export type CreateEncodeProfile = z.infer<typeof CreateEncodeProfileSchema>
export type UpdateEncodeProfile = z.infer<typeof UpdateEncodeProfileSchema>
export type BenchmarkRequest = z.infer<typeof BenchmarkRequestSchema>
export type BenchmarkResponse = z.infer<typeof BenchmarkResponseSchema>
export type BenchmarkLog = z.infer<typeof BenchmarkLogSchema>
export type BenchmarkHistoryResponse = z.infer<typeof BenchmarkHistoryResponseSchema>
export type EncodeJobStatus = z.infer<typeof EncodeJobStatusSchema>
export type EncodeJob = z.infer<typeof EncodeJobSchema>
export type CreateEncodeJob = z.infer<typeof CreateEncodeJobSchema>
export type EncodeJobListQuery = z.infer<typeof EncodeJobListQuerySchema>
export type EncodeJobListResponse = z.infer<typeof EncodeJobListResponseSchema>

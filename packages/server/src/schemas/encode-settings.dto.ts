import { z } from 'zod'

export const ENCODE_CONCURRENCY_MIN = 1
export const ENCODE_CONCURRENCY_MAX = 8

export const EncodeSettingsResponseSchema = z.object({
  concurrency: z.number().int().min(ENCODE_CONCURRENCY_MIN).max(ENCODE_CONCURRENCY_MAX),
  envDefault: z.number().int().min(ENCODE_CONCURRENCY_MIN).max(ENCODE_CONCURRENCY_MAX),
  min: z.literal(ENCODE_CONCURRENCY_MIN),
  max: z.literal(ENCODE_CONCURRENCY_MAX),
  runningCount: z.number().int().nonnegative()
})

export const UpdateEncodeSettingsSchema = z.object({
  // Strict number (no coercion): strings, floats, booleans and out-of-range values are rejected with 400.
  concurrency: z.number().int().min(ENCODE_CONCURRENCY_MIN).max(ENCODE_CONCURRENCY_MAX)
})

export type EncodeSettingsResponse = z.infer<typeof EncodeSettingsResponseSchema>
export type UpdateEncodeSettings = z.infer<typeof UpdateEncodeSettingsSchema>

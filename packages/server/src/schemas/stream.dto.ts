import { z } from 'zod'

export const StreamModeSchema = z.enum(['hls', 'hls-low', 'll-hls', 'mpegts'])
export type StreamMode = z.infer<typeof StreamModeSchema>

/* Phase 2: dual-mono channel selection ('both' keeps the original stereo mix). */
export const DualMonoModeSchema = z.enum(['both', 'main', 'sub'])
export type DualMonoMode = z.infer<typeof DualMonoModeSchema>

/* Phase 2: audio-relative track index (`-map 0:a:N`). */
export const AudioTrackIndexSchema = z.number().int().min(0).max(15)

export const StreamSchema = z.object({
  sessionId: z.string().uuid(),
  channelId: z.string(),
  playlistUrl: z.string(),
  mode: StreamModeSchema.optional(),
  createdAt: z.number().int(),
  viewerCount: z.number().int()
})

export const StartStreamResponseSchema = z.object({
  sessionId: z.string().uuid(),
  playlistUrl: z.string(),
  mode: StreamModeSchema.optional(),
  /* Additive (Phase 2): true when serving chase playback of an in-progress recording. */
  isChase: z.boolean().optional()
})

export const StartStreamRequestSchema = z.object({
  codec: z.enum(['avc', 'hevc']),
  quality: z.enum(['low', 'mid', 'high']),
  mode: StreamModeSchema.optional().default('hls'),
  /* Additive (Phase 2): live audio selection is best-effort (`-map 0:a:N?`). */
  audioTrackIndex: AudioTrackIndexSchema.optional().default(0),
  dualMonoMode: DualMonoModeSchema.optional().default('both')
})

/* Phase 2: optional body for POST /api/streams/recording/:recordingId (an empty body stays valid). */
export const StartRecordingStreamRequestSchema = z.object({
  audioTrackIndex: AudioTrackIndexSchema.optional().default(0),
  dualMonoMode: DualMonoModeSchema.optional().default('both')
})

export const StreamInfoSchema = z.object({
  codec: z.enum(['avc', 'hevc']),
  resolution: z.string().regex(/^\d+x\d+$/),
  bitrate: z.number().int().nonnegative(),
  fps: z.number().nonnegative(),
  hwAccel: z.enum(['none', 'nvenc', 'qsv', 'vaapi', 'amf']),
  viewerCount: z.number().int().nonnegative(),
  droppedFrames: z.number().int().nonnegative(),
  /** Client-side buffer in seconds. Server always returns 0; hls.js overlays the real value. */
  bufferSec: z.number().nonnegative()
})

export type Stream = z.infer<typeof StreamSchema>
export type StartStreamResponse = z.infer<typeof StartStreamResponseSchema>
export type StartStreamRequest = z.infer<typeof StartStreamRequestSchema>
export type StartRecordingStreamRequest = z.infer<typeof StartRecordingStreamRequestSchema>
export type StreamInfo = z.infer<typeof StreamInfoSchema>

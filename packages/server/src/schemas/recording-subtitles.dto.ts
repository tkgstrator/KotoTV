import { z } from 'zod'

export const SubtitleTrackSchema = z.object({
  /* Subtitle-relative index (the `N` in `-map 0:s:N`); may have gaps when bitmap tracks are skipped. */
  index: z.number().int().min(0),
  language: z.string().nullable(),
  title: z.string().nullable()
})

export const SubtitleTracksResponseSchema = z.object({ tracks: z.array(SubtitleTrackSchema) })

export const SubtitleCueSchema = z.object({
  startMs: z.number().int().min(0),
  endMs: z.number().int().positive(),
  /* Plain text; `\n` separates lines. */
  text: z.string().min(1)
})

export const SubtitleCuesResponseSchema = z.object({ cues: z.array(SubtitleCueSchema) })

export type SubtitleTrack = z.infer<typeof SubtitleTrackSchema>
export type SubtitleTracksResponse = z.infer<typeof SubtitleTracksResponseSchema>
export type SubtitleCue = z.infer<typeof SubtitleCueSchema>
export type SubtitleCuesResponse = z.infer<typeof SubtitleCuesResponseSchema>

// Container choice of post-recording encodes (`ENCODE_CONTAINER=mkv` opts in, MP4 is the default) and
// the container-dependent FFmpeg args: audio layout, embedded / sidecar subtitles and muxer flags.
// Pure functions.

import type { FfprobeJson } from '@server/lib/ffprobe'

export type EncodeContainer = 'mp4' | 'mkv'

export function encodeContainer(): EncodeContainer {
  return process.env.ENCODE_CONTAINER === 'mkv' ? 'mkv' : 'mp4'
}

export const ENCODE_AUDIO_BITRATE = '192k'
export const ENCODE_SURROUND_BITRATE = '384k'

/** ASS file muxed as its own subtitle track. `language` is an ISO 639-2 code. */
export type SidecarSubtitle = { path: string; language: string }
/** Subtitle stream of the source; `index` is subtitle-relative (`-map 0:s:<index>`). */
export type EmbeddedSubtitle = { index: number; encoder: 'copy' | 'ass' | 'mov_text' }

export type MappedTiming = {
  /** Source timestamp FFmpeg maps to 0. */
  startTimeSec: number | null
  /** Length of the output timeline that starts there. */
  mappedDurationSec: number | null
}

/**
 * Timing of the streams an encode maps (first video, all audio). The container's own start and duration
 * also cover caption streams, which often start earlier and are not mapped.
 */
export function mappedTiming(json: FfprobeJson): MappedTiming {
  const num = (v: unknown) => Number.parseFloat(String(v ?? ''))
  const streams = json.streams ?? []
  const video = streams.find((s) => s.codec_type === 'video')
  const starts = [video, ...streams.filter((s) => s.codec_type === 'audio')]
    .map((s) => num(s?.start_time))
    .filter(Number.isFinite)
  if (starts.length === 0) return { startTimeSec: null, mappedDurationSec: null }
  const start = Math.min(...starts)
  const duration = num(json.format?.start_time) + num(json.format?.duration) - start
  return { startTimeSec: start, mappedDurationSec: duration > 0 ? duration : null }
}

const TEXT_SUBTITLE_CODECS = new Set(['ass', 'ssa', 'subrip', 'srt', 'webvtt', 'mov_text', 'text'])
const MKV_COPY_CODECS = new Set([
  'ass',
  'ssa',
  'subrip',
  'srt',
  'webvtt',
  'hdmv_pgs_subtitle',
  'dvd_subtitle',
  'dvb_subtitle'
])

/** Which embedded subtitles survive a re-encode. `complete` is false when one has no equivalent. */
export function planEmbeddedSubtitles(
  container: EncodeContainer,
  codecs: readonly string[]
): { embedded: EmbeddedSubtitle[]; complete: boolean } {
  const embedded = codecs.flatMap((codec, index): EmbeddedSubtitle[] => {
    if (container === 'mkv' && MKV_COPY_CODECS.has(codec)) return [{ index, encoder: 'copy' }]
    if (!TEXT_SUBTITLE_CODECS.has(codec)) return []
    return [{ index, encoder: container === 'mkv' ? 'ass' : 'mov_text' }]
  })
  return { embedded, complete: embedded.length === codecs.length }
}

/** MKV keeps each track's channel count; the explicit `-ac` also gives dual-mono a valid AAC layout. */
function buildMkvAudioArgs(channels: readonly number[]): string[] {
  return channels.flatMap((count, i) => {
    const known = count >= 1 ? count : 2
    const ac = known === 7 || known > 8 ? 6 : known
    return [`-ac:a:${i}`, String(ac), `-b:a:${i}`, ac > 2 ? ENCODE_SURROUND_BITRATE : ENCODE_AUDIO_BITRATE]
  })
}

export type ContainerArgsOptions = {
  container: EncodeContainer
  /** Channel count per source audio track (MKV only; MP4 always downmixes to stereo). */
  audioChannels?: readonly number[]
  embedded?: readonly EmbeddedSubtitle[]
  sidecars?: readonly SidecarSubtitle[]
}

/** Extra inputs (after the source), stream mapping and audio / subtitle / muxer output args. */
export function buildContainerArgs(opts: ContainerArgsOptions): { inputs: string[]; maps: string[]; output: string[] } {
  const { container, audioChannels = [], embedded = [], sidecars = [] } = opts
  const mkv = container === 'mkv'
  return {
    inputs: sidecars.flatMap((s) => ['-f', 'ass', '-i', s.path]),
    maps: [
      ...['-map', '0:v:0', '-map', '0:a?'],
      ...embedded.flatMap((s) => ['-map', `0:s:${s.index}`]),
      ...sidecars.flatMap((_, i) => ['-map', `${i + 1}:s:0`])
    ],
    output: [
      ...['-c:a', 'aac', ...(mkv ? [] : ['-ac', '2']), '-b:a', ENCODE_AUDIO_BITRATE],
      ...(mkv ? buildMkvAudioArgs(audioChannels) : []),
      ...embedded.flatMap((s, i) => [`-c:s:${i}`, s.encoder]),
      ...sidecars.flatMap((s, i) => {
        const n = embedded.length + i
        return [`-c:s:${n}`, 'copy', `-metadata:s:s:${n}`, `language=${s.language}`]
      }),
      ...['-max_muxing_queue_size', '1024'],
      // Captions stay off until the viewer picks them: FFmpeg would flag the first one default.
      ...(mkv && embedded.length + sidecars.length > 0 ? ['-disposition:s', '0'] : []),
      ...(mkv ? ['-default_mode', 'infer_no_subs', '-f', 'matroska'] : ['-movflags', '+faststart', '-f', 'mp4'])
    ]
  }
}

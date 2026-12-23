// FFmpeg audio side (Phase 2): track selection, dual-mono decoding and the stereo AAC output chain.
// Pure functions. With defaults (track 0, 'both') every builder emits the exact Phase 1 audio args.

import type { AudioSelection, DualMonoMode } from '@server/services/recording-types'

export type { AudioSelection, DualMonoMode }

export const DEFAULT_AUDIO_SELECTION: AudioSelection = Object.freeze({ audioTrackIndex: 0, dualMonoMode: 'both' })

/** Initial-PTS alignment so fMP4/TS segments never start with an audio gap (live / LL-HLS / MPEG-TS / chase). */
export const AUDIO_RESAMPLE_FILTER = 'aresample=async=1:first_pts=0'

/**
 * Decoder-side flags placed BEFORE `-i`. `-dual_mono_mode main|sub` makes FFmpeg's native AAC decoder
 * pick one channel of ISDB-T SCE+SCE dual-mono. Only emit when the input track is (or may be) AAC.
 */
export function buildAudioInputFlags(opts: { dualMonoMode?: DualMonoMode; enableAacDualMono?: boolean }): string[] {
  const { dualMonoMode = 'both', enableAacDualMono = false } = opts
  return dualMonoMode !== 'both' && enableAacDualMono ? ['-dual_mono_mode', dualMonoMode] : []
}

/** Map the first video stream and the selected audio stream (`?` keeps audio-less inputs alive). */
export function buildAudioMapping(audioTrackIndex = 0): string[] {
  return ['-map', '0:v:0', '-map', `0:a:${audioTrackIndex}?`]
}

/**
 * `-af` filter chain. `aformat=channel_layouts=stereo,` precedes `pan` so mono output of
 * `-dual_mono_mode` upmixes to (ch, ch), stereo CPE dual-mono selects L or R, and true mono /
 * 5.1 inputs never crash FFmpeg or render silence.
 */
export function buildAudioFilter(dualMonoMode: DualMonoMode, includeResample: boolean): string | null {
  const filters: string[] = []
  if (dualMonoMode === 'main') filters.push('aformat=channel_layouts=stereo', 'pan=stereo|c0=c0|c1=c0')
  if (dualMonoMode === 'sub') filters.push('aformat=channel_layouts=stereo', 'pan=stereo|c0=c1|c1=c1')
  if (includeResample) filters.push(AUDIO_RESAMPLE_FILTER)
  return filters.length > 0 ? filters.join(',') : null
}

/** Stereo AAC encode flags + optional `-af` chain. */
export function buildAudioFlags(opts: {
  audioBitrate?: number
  dualMonoMode?: DualMonoMode
  includeResample: boolean
}): string[] {
  const { audioBitrate = 128, dualMonoMode = 'both', includeResample } = opts
  const filter = buildAudioFilter(dualMonoMode, includeResample)
  return ['-c:a', 'aac', '-ac', '2', '-b:a', `${audioBitrate}k`, ...(filter ? ['-af', filter] : [])]
}

export function isDefaultAudioSelection(audio: Partial<AudioSelection> | undefined): boolean {
  return (audio?.audioTrackIndex ?? 0) === 0 && (audio?.dualMonoMode ?? 'both') === 'both'
}

/**
 * Cache / session-key suffix for an audio variant: '' for the default `(0, 'both')` (keeps Phase 1
 * paths such as `.hls-cache/<recordingId>`), else `_a<idx>_<dualMonoMode>`.
 */
export function audioVariantSuffix(audio: Partial<AudioSelection> | undefined): string {
  if (isDefaultAudioSelection(audio)) return ''
  return `_a${audio?.audioTrackIndex ?? 0}_${audio?.dualMonoMode ?? 'both'}`
}

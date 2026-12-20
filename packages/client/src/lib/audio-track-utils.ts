import type { AudioTrack } from '@server/schemas/recording.dto'
import type { DualMonoMode } from '@server/schemas/stream.dto'

export type { AudioTrack, DualMonoMode }

/** ISO 639-2 codes that ARIB broadcasts actually carry, mapped to short Japanese labels. */
const LANGUAGE_LABELS: Record<string, string> = {
  jpn: '日本語',
  eng: '英語',
  kor: '韓国語',
  chi: '中国語',
  zho: '中国語',
  fre: 'フランス語',
  fra: 'フランス語',
  ger: 'ドイツ語',
  deu: 'ドイツ語',
  spa: 'スペイン語',
  und: '不明'
}

export const DUAL_MONO_OPTIONS: readonly { value: DualMonoMode; label: string }[] = [
  { value: 'main', label: '主音声' },
  { value: 'sub', label: '副音声' },
  { value: 'both', label: '主+副' }
]

/** Live streams cannot be probed up front, so the picker offers the first two tracks (best-effort `-map 0:a:N?`). */
export const LIVE_AUDIO_TRACK_INDEXES: readonly number[] = [0, 1]

export const DEFAULT_AUDIO_TRACK_INDEX = 0
export const DEFAULT_DUAL_MONO_MODE: DualMonoMode = 'both'

export function languageLabel(language: string | null | undefined): string | null {
  if (!language) return null
  const key = language.trim().toLowerCase()
  if (!key) return null
  return LANGUAGE_LABELS[key] ?? key.toUpperCase()
}

function channelSummary(track: Pick<AudioTrack, 'channels' | 'channelLayout'>): string | null {
  if (track.channelLayout) {
    const layout = track.channelLayout.toLowerCase()
    if (layout === 'mono') return 'モノラル'
    if (layout === 'stereo') return 'ステレオ'
    return track.channelLayout
  }
  if (track.channels === 1) return 'モノラル'
  if (track.channels === 2) return 'ステレオ'
  if (track.channels > 2) return `${track.channels}ch`
  return null
}

/** `音声 1 (日本語 · デュアルモノ)` — title, language and layout are folded into a single parenthesised summary. */
export function formatAudioTrackLabel(track: AudioTrack): string {
  const base = `音声 ${track.index + 1}`
  const details: string[] = []
  const title = track.title?.trim()
  if (title) details.push(title)
  const lang = languageLabel(track.language)
  if (lang && lang !== title) details.push(lang)
  const layout = track.isDualMono ? 'デュアルモノ' : channelSummary(track)
  if (layout) details.push(layout)
  return details.length > 0 ? `${base} (${details.join(' · ')})` : base
}

export function dualMonoLabel(mode: DualMonoMode): string {
  return DUAL_MONO_OPTIONS.find((o) => o.value === mode)?.label ?? mode
}

/** Track switching is only meaningful when the recording carries more than one audio stream. */
export function shouldShowTrackPicker(tracks: readonly AudioTrack[] | null | undefined): boolean {
  return (tracks?.length ?? 0) > 1
}

/** Dual-mono selection applies to the currently selected track only. */
export function shouldShowDualMonoPicker(
  tracks: readonly AudioTrack[] | null | undefined,
  selectedIndex: number
): boolean {
  return tracks?.find((t) => t.index === selectedIndex)?.isDualMono ?? false
}

export function shouldShowAudioPicker(
  tracks: readonly AudioTrack[] | null | undefined,
  selectedIndex: number
): boolean {
  return shouldShowTrackPicker(tracks) || shouldShowDualMonoPicker(tracks, selectedIndex)
}

/** Short trigger caption, e.g. `音声 2` or `音声 1 · 副音声`. */
export function audioSelectionSummary(index: number, mode: DualMonoMode): string {
  const base = `音声 ${index + 1}`
  return mode === 'both' ? base : `${base} · ${dualMonoLabel(mode)}`
}

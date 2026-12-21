import type { AudioTrack } from '@server/schemas/recording.dto'

export type { AudioTrack }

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

export function languageLabel(language: string | null | undefined): string | null {
  if (!language) return null
  const key = language.trim().toLowerCase()
  if (!key) return null
  return LANGUAGE_LABELS[key] ?? key.toUpperCase()
}

/** Human-readable channel layout (`mono` → `モノラル`); falls back to the channel count. */
export function formatChannelLayout(track: Pick<AudioTrack, 'channels' | 'channelLayout'>): string | null {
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
  const layout = track.isDualMono ? 'デュアルモノ' : formatChannelLayout(track)
  if (layout) details.push(layout)
  return details.length > 0 ? `${base} (${details.join(' · ')})` : base
}

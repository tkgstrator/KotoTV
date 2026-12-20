import { describe, expect, test } from 'bun:test'
import {
  type AudioTrack,
  audioSelectionSummary,
  formatAudioTrackLabel,
  languageLabel,
  shouldShowAudioPicker,
  shouldShowDualMonoPicker,
  shouldShowTrackPicker
} from '@/lib/audio-track-utils'

function track(partial: Partial<AudioTrack> & { index: number }): AudioTrack {
  return {
    streamIndex: partial.index + 1,
    codec: 'aac',
    language: null,
    title: null,
    channels: 2,
    channelLayout: 'stereo',
    isDualMono: false,
    ...partial
  }
}

describe('formatAudioTrackLabel', () => {
  test('uses a 1-based index', () => {
    expect(formatAudioTrackLabel(track({ index: 0, channelLayout: null, channels: 0 }))).toBe('音声 1')
  })

  test('includes language and layout', () => {
    expect(formatAudioTrackLabel(track({ index: 1, language: 'eng' }))).toBe('音声 2 (英語 · ステレオ)')
  })

  test('marks dual mono instead of the channel layout', () => {
    expect(formatAudioTrackLabel(track({ index: 0, language: 'jpn', isDualMono: true }))).toBe(
      '音声 1 (日本語 · デュアルモノ)'
    )
  })

  test('prefers an explicit title and falls back to channel count', () => {
    expect(formatAudioTrackLabel(track({ index: 0, title: '解説', channelLayout: null, channels: 6 }))).toBe(
      '音声 1 (解説 · 6ch)'
    )
  })
})

describe('languageLabel', () => {
  test('maps known codes and upper-cases unknown ones', () => {
    expect(languageLabel('JPN')).toBe('日本語')
    expect(languageLabel('ita')).toBe('ITA')
    expect(languageLabel('')).toBeNull()
    expect(languageLabel(null)).toBeNull()
  })
})

describe('picker visibility', () => {
  const single = [track({ index: 0 })]
  const dual = [track({ index: 0, isDualMono: true })]
  const multi = [track({ index: 0 }), track({ index: 1, language: 'eng' })]

  test('track picker needs more than one track', () => {
    expect(shouldShowTrackPicker(undefined)).toBe(false)
    expect(shouldShowTrackPicker([])).toBe(false)
    expect(shouldShowTrackPicker(single)).toBe(false)
    expect(shouldShowTrackPicker(multi)).toBe(true)
  })

  test('dual-mono picker follows the selected track', () => {
    expect(shouldShowDualMonoPicker(dual, 0)).toBe(true)
    expect(shouldShowDualMonoPicker(dual, 1)).toBe(false)
    expect(shouldShowDualMonoPicker(multi, 0)).toBe(false)
    expect(shouldShowDualMonoPicker(null, 0)).toBe(false)
  })

  test('audio picker is shown for multi-track or dual-mono only', () => {
    expect(shouldShowAudioPicker(single, 0)).toBe(false)
    expect(shouldShowAudioPicker(dual, 0)).toBe(true)
    expect(shouldShowAudioPicker(multi, 0)).toBe(true)
  })
})

describe('audioSelectionSummary', () => {
  test('omits the default dual-mono mode', () => {
    expect(audioSelectionSummary(0, 'both')).toBe('音声 1')
    expect(audioSelectionSummary(1, 'sub')).toBe('音声 2 · 副音声')
  })
})

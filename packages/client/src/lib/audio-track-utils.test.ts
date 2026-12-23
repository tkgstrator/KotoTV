import { describe, expect, test } from 'bun:test'
import { type AudioTrack, formatAudioTrackLabel, formatChannelLayout, languageLabel } from '@/lib/audio-track-utils'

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

describe('formatChannelLayout', () => {
  test('prefers the layout name and falls back to the channel count', () => {
    expect(formatChannelLayout({ channels: 1, channelLayout: 'mono' })).toBe('モノラル')
    expect(formatChannelLayout({ channels: 2, channelLayout: 'stereo' })).toBe('ステレオ')
    expect(formatChannelLayout({ channels: 6, channelLayout: '5.1(side)' })).toBe('5.1(side)')
    expect(formatChannelLayout({ channels: 6, channelLayout: null })).toBe('6ch')
    expect(formatChannelLayout({ channels: 0, channelLayout: null })).toBeNull()
  })
})

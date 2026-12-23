import { describe, expect, test } from 'bun:test'
import { SubtitleLimitError, srtToCues, toPlainText } from '@server/lib/subtitle-cues'

const srt = (...cues: Array<[timing: string, text: string]>) =>
  cues.map(([timing, text], i) => `${i + 1}\n${timing}\n${text}\n\n`).join('')

describe('toPlainText', () => {
  test('drops ASS overrides, HTML, drawings, control characters and blank lines', () => {
    expect(toPlainText('<font size="36"><b>{\\an1}字幕</b></font>')).toBe('字幕')
    expect(toPlainText('<<b>i>x</i>')).toBe('x')
    expect(toPlainText('a\\Nb\\hc\n\n\u0007 d ')).toBe('a\nb c\nd')
    expect(toPlainText('m 0 0 l 100 0 100 100 0 100')).toBe('')
  })

  test('keeps ordinary text that merely resembles markup', () => {
    expect(toPlainText('1 < 2 & 3 > 2 {注}')).toBe('1 < 2 & 3 > 2 {注}')
    expect(toPlainText('m 10 20')).toBe('m 10 20')
  })
})

describe('srtToCues', () => {
  test('empty input has no cues', () => {
    expect(srtToCues('')).toEqual([])
  })

  test('joins simultaneous fragments in source order and drops layered duplicates', () => {
    const t = '00:00:01,000 --> 00:00:03,500'
    expect(srtToCues(srt([t, '上の行'], [t, '上の行'], [t, '下の行']))).toEqual([
      { startMs: 1000, endMs: 3500, text: '上の行\n下の行' }
    ])
  })

  test('splits partially overlapping fragments into non-overlapping cues', () => {
    expect(srtToCues(srt(['00:00:01,000 --> 00:00:03,000', 'A'], ['00:00:02,000 --> 00:00:05,000', 'B']))).toEqual([
      { startMs: 1000, endMs: 2000, text: 'A' },
      { startMs: 2000, endMs: 3000, text: 'A\nB' },
      { startMs: 3000, endMs: 5000, text: 'B' }
    ])
  })

  test('sorts by time, keeps gaps and drops empty or zero-length cues', () => {
    expect(
      srtToCues(
        srt(
          ['01:00:05,000 --> 01:00:06,000', 'late'],
          ['00:00:01,000 --> 00:00:02,000', 'early'],
          ['00:00:03,000 --> 00:00:04,000', '{\\pos(1,2)}'],
          ['00:00:04,000 --> 00:00:04,000', 'zero']
        )
      )
    ).toEqual([
      { startMs: 1000, endMs: 2000, text: 'early' },
      { startMs: 3_605_000, endMs: 3_606_000, text: 'late' }
    ])
  })

  test('open-ended captions last until the next caption', () => {
    expect(
      srtToCues(srt(['00:00:01,000 --> 1193:02:48,295', 'first'], ['00:00:04,000 --> 1193:02:51,295', 'last']))
    ).toEqual([
      { startMs: 1000, endMs: 4000, text: 'first' },
      { startMs: 4000, endMs: 14_000, text: 'last' }
    ])
  })

  test('blank lines and timing-like text inside a cue do not start a new cue', () => {
    const cues = srtToCues(
      srt(
        ['00:00:01,000 --> 00:00:02,000', 'a\n\n7\n00:00:09,000 --> 00:00:10,000\nb'],
        ['00:00:03,000 --> 00:00:04,000', 'c']
      )
    )
    expect(cues.map((c) => c.startMs)).toEqual([1000, 3000])
    expect(cues[0]?.text).toContain('b')
  })

  test('accepts the CRLF line endings written by older FFmpeg builds', () => {
    const lf = srt(['00:00:01,000 --> 00:00:02,000', 'a\nb'], ['00:00:03,000 --> 00:00:04,000', 'c'])
    expect(srtToCues(lf.replaceAll('\n', '\r\n'))).toEqual(srtToCues(lf))
    expect(srtToCues(lf)).toHaveLength(2)
  })

  test('rejects tracks with an absurd number of cues', () => {
    const many = Array.from({ length: 50_001 }, (): [string, string] => ['00:00:01,000 --> 00:00:02,000', 'x'])
    expect(() => srtToCues(srt(...many))).toThrow(SubtitleLimitError)
  })
})

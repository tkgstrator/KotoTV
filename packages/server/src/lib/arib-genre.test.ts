import { describe, expect, test } from 'bun:test'
import {
  aribGenreToString,
  aribMajorGenre,
  aribSubGenre,
  expandGenreFilter,
  extractProgramGenres
} from '@server/lib/arib-genre'

describe('ARIB STD-B10 Table H-1 genre mapping', () => {
  test('lv2 is 0-indexed (not shifted by +1)', () => {
    expect(aribMajorGenre(0)).toBe('ニュース/報道')
    expect(aribSubGenre(0, 0)).toBe('定時・総合')
    expect(aribGenreToString(0, 0)).toBe('定時・総合')

    expect(aribMajorGenre(7)).toBe('アニメ/特撮')
    expect(aribSubGenre(7, 0)).toBe('国内アニメ')
    expect(aribSubGenre(7, 1)).toBe('海外アニメ')
    expect(aribSubGenre(7, 2)).toBe('特撮')
    expect(aribGenreToString(7, 0)).toBe('国内アニメ')
    expect(aribGenreToString(7, 15)).toBe('アニメ/特撮')
  })

  test('lv1=14 (0xE extended nibble) is skipped in extractProgramGenres', () => {
    expect(aribMajorGenre(14)).toBeNull()
    expect(aribSubGenre(14, 0)).toBeNull()
    expect(
      extractProgramGenres([
        { lv1: 7, lv2: 0 },
        { lv1: 14, lv2: 1 },
        { lv1: 3, lv2: 0 }
      ])
    ).toEqual(['国内アニメ', '国内ドラマ'])
  })

  test('expandGenreFilter expands numeric lv1 codes, major labels, and sub-labels', () => {
    const fromCode = expandGenreFilter(['7'])
    expect(fromCode).toContain('アニメ/特撮')
    expect(fromCode).toContain('国内アニメ')
    expect(fromCode).toContain('海外アニメ')
    expect(fromCode).toContain('特撮')

    const fromMajor = expandGenreFilter(['ドラマ'])
    expect(fromMajor).toContain('ドラマ')
    expect(fromMajor).toContain('国内ドラマ')
    expect(fromMajor).toContain('海外ドラマ')
    expect(fromMajor).toContain('時代劇')

    const fromSub = expandGenreFilter(['国内アニメ'])
    expect(fromSub).toEqual(['国内アニメ'])
  })
})

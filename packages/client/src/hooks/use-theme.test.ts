import { describe, expect, test } from 'bun:test'
import { THEME_STORAGE_KEY, toThemeChoice } from '@/hooks/use-theme'

describe('toThemeChoice', () => {
  test('passes through known choices', () => {
    expect(toThemeChoice('light')).toBe('light')
    expect(toThemeChoice('dark')).toBe('dark')
    expect(toThemeChoice('system')).toBe('system')
  })

  test('falls back to system for unknown or missing values', () => {
    expect(toThemeChoice(undefined)).toBe('system')
    expect(toThemeChoice('tech')).toBe('system')
  })

  test('keeps the legacy storage key so saved preferences survive', () => {
    expect(THEME_STORAGE_KEY).toBe('kototv-theme')
  })
})

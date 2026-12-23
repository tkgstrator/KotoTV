import { useTheme as useNextTheme } from 'next-themes'
import { useCallback } from 'react'

export type ThemeChoice = 'light' | 'dark' | 'system'
export type ResolvedTheme = 'light' | 'dark'

/**
 * Single storage key shared with `<ThemeProvider storageKey>` in `main.tsx`.
 * Kept identical to the previous hand-rolled hook so saved preferences survive.
 */
export const THEME_STORAGE_KEY = 'kototv-theme'

export function toThemeChoice(v: string | undefined): ThemeChoice {
  return v === 'light' || v === 'dark' || v === 'system' ? v : 'system'
}

/**
 * Thin typed wrapper over `next-themes` so every control (TopBar toggle,
 * Settings > 表示) reads and writes the same provider state and storage key.
 */
export function useTheme() {
  const { theme, resolvedTheme, setTheme: setNextTheme } = useNextTheme()
  const setTheme = useCallback((next: ThemeChoice) => setNextTheme(next), [setNextTheme])
  return {
    theme: toThemeChoice(theme),
    resolved: (resolvedTheme === 'dark' ? 'dark' : 'light') as ResolvedTheme,
    setTheme
  }
}

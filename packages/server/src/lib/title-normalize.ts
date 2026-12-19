/**
 * Markers that indicate a rerun/repeat broadcast.
 * Bare single kanji `再` is ONLY matched when enclosed in brackets (e.g. [再], (再), 【再】)
 * or represented by the ARIB enclosed ideographic symbol `🈞` (U+1F21E), so normal words
 * like `再会` or `再生` are never corrupted.
 */
const RERUN_PATTERN =
  /[\s\u3000]*(?:(?:\[|\()[\s\u3000]*(?:リピート|再放送|再|リピ|repeat)[\s\u3000]*(?:\]|\))|\u{1F21E}|(?:^|[\s\u3000])(?:再放送|リピート)(?=$|[\s\u3000]))[\s\u3000]*/giu

const RERUN_DETECT_PATTERN =
  /(?:(?:\[|\(|【|（)[\s\u3000]*(?:リピート|再放送|再|リピ|repeat)[\s\u3000]*(?:\]|\)|】|）)|\u{1F21E}|(?:^|[\s\u3000])再放送(?=$|[\s\u3000]))/iu

const NEW_PROGRAM_PATTERN = /(?:(?:\[|\(|【|（)[\s\u3000]*新[\s\u3000]*(?:\]|\)|】|）)|\u{1F21F}|新番組)/u

const EPISODE_MARKER_PATTERN =
  /(?:#\s*\d+|第\s*\d+\s*[話回弾部章幕夜]|ep\.?\s*\d+|episode\s*\d+|vol\.?\s*\d+|part\s*\d+|パート\s*\d+|\b\d+\s*話\b|前編|後編|完結編|最終回|最終話)/iu

function normalizeWidth(input: string): string {
  return input
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/＃/g, '#')
    .replace(/！/g, '!')
    .replace(/？/g, '?')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/［/g, '[')
    .replace(/］/g, ']')
    .replace(/【/g, '[')
    .replace(/】/g, ']')
}

export function isRerunTitle(title: string): boolean {
  return RERUN_DETECT_PATTERN.test(title)
}

export function isNewProgramTitle(title: string): boolean {
  return NEW_PROGRAM_PATTERN.test(title)
}

/**
 * Normalize a program title for duplicate-detection purposes.
 *
 * Applied in order:
 * 1. Fullwidth → halfwidth: digits, ASCII letters, common symbols
 * 2. Rerun marker removal (bracketed markers, 🈞, or standalone 再放送/リピート)
 * 3. Whitespace normalization (fullwidth space → space, collapse runs, trim)
 * 4. Lowercase (affects ASCII letters only; Japanese is unchanged)
 */
export function normalizeTitleForDedup(title: string): string {
  let s = normalizeWidth(title)

  RERUN_PATTERN.lastIndex = 0
  s = s.replace(RERUN_PATTERN, ' ')

  s = s
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return s.toLowerCase()
}

/**
 * Build a stable deduplication key for a program.
 *
 * - If the normalized title contains an episode marker (e.g. `#01`, `第3話`, `最終回`),
 *   key on the normalized title alone so rebroadcasts match across minor synopsis edits.
 * - Otherwise, if a non-empty description is present, include the normalized description
 *   prefix (60 chars) so distinct episodes of daily/weekly shows are not conflated.
 * - If neither an episode marker nor a description is present, return `null` (skip dedup)
 *   rather than falsely skipping all future airings of a recurring show.
 */
export function buildProgramDedupKey(title: string, description?: string | null): string | null {
  const normTitle = normalizeTitleForDedup(title)
  if (!normTitle) return null

  if (EPISODE_MARKER_PATTERN.test(normTitle)) {
    return `ep:${normTitle}`
  }

  const desc = description
    ? normalizeWidth(description)
        .replace(/\u3000/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
    : ''

  if (desc.length > 0) {
    return `desc:${normTitle}::${desc.slice(0, 60)}`
  }

  return null
}

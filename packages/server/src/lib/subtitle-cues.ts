// SRT (as written by FFmpeg's srt muxer) -> plain-text, non-overlapping cues. Pure functions.

import type { SubtitleCue } from '@server/schemas/recording-subtitles.dto'

const MAX_FRAGMENTS = 50_000
const MAX_FRAGMENT_CHARS = 4_096
const MAX_SIMULTANEOUS = 32
const MAX_TAG_PASSES = 4
const MAX_TOTAL_CHARS = 8 * 1024 * 1024
/** ARIB captions without a known end are stored with a ~1193h duration: "until the next caption". */
const OPEN_ENDED_MS = 60 * 60 * 1000
const OPEN_ENDED_FALLBACK_MS = 10_000

const TIMING_RE = /^(\d{2,}):(\d{2}):(\d{2})[,.](\d{3}) --> (\d{2,}):(\d{2}):(\d{2})[,.](\d{3})/
const TAG_RE = /<\/?[a-z][^<>]*>|<!--[^<>]*-->|\{\\[^{}]*\}/gi
/** A line holding only an ASS vector drawing, whose `{\p1}` marker FFmpeg has already dropped. */
const DRAWING_RE = /^m(?:\s+-?\d+(?:\.\d+)?){2}\s+[mnlbspc](?:\s+(?:[mnlbspc]|-?\d+(?:\.\d+)?))*$/

export class SubtitleLimitError extends Error {
  constructor() {
    super('subtitle track is too large')
    this.name = 'SubtitleLimitError'
  }
}

type Fragment = { startMs: number; endMs: number; text: string }

/** Drop ASS overrides, HTML-like tags, vector drawings, control characters and blank lines. */
export function toPlainText(raw: string): string {
  let text = raw.slice(0, MAX_FRAGMENT_CHARS)
  // Removing a tag can join its surroundings into a new one (`<<b>b>`), so repeat a few times.
  for (let pass = 0; pass < MAX_TAG_PASSES; pass++) text = text.replace(TAG_RE, '')
  return text
    .replace(/\\[Nn]/g, '\n')
    .replace(/\\h/g, ' ')
    .replace(/[^\P{Cc}\n\t]|\uFEFF/gu, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !DRAWING_RE.test(line))
    .join('\n')
}

function toMs(match: RegExpExecArray, offset: number): number {
  const part = (i: number) => Number(match[offset + i])
  return ((part(0) * 60 + part(1)) * 60 + part(2)) * 1000 + part(3)
}

/**
 * Split SRT into fragments. A cue body may itself contain blank lines or timing-like text, so a cue
 * only begins where the muxer's sequential counter is directly followed by a timing line.
 */
function parseFragments(srt: string): Fragment[] {
  const lines = srt.split(/\r?\n/)
  const fragments: Fragment[] = []
  let timing: RegExpExecArray | null = null
  let body: string[] = []
  const flush = () => {
    if (timing) fragments.push({ startMs: toMs(timing, 1), endMs: toMs(timing, 5), text: toPlainText(body.join('\n')) })
    body = []
  }
  let nextNumber = 1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const header =
      line === String(nextNumber) && (i === 0 || lines[i - 1] === '') ? TIMING_RE.exec(lines[i + 1] ?? '') : null
    if (!header) {
      body.push(line)
      continue
    }
    flush()
    if (nextNumber > MAX_FRAGMENTS) throw new SubtitleLimitError()
    timing = header
    nextNumber++
    i++
  }
  flush()
  return fragments
}

/** End open-ended fragments at the next caption. `fragments` must be sorted by start. */
function closeOpenEnded(fragments: Fragment[]): Fragment[] {
  let nextStart: number | null = null
  const closed: Fragment[] = []
  for (let i = fragments.length - 1; i >= 0; i--) {
    const f = fragments[i] as Fragment
    const later = fragments[i + 1]
    if (later && later.startMs > f.startMs) nextStart = later.startMs
    const openEnded = f.endMs - f.startMs >= OPEN_ENDED_MS
    closed.push(openEnded ? { ...f, endMs: nextStart ?? f.startMs + OPEN_ENDED_FALLBACK_MS } : f)
  }
  return closed.reverse()
}

/**
 * Convert SRT to cues that never overlap. ASS captions position each on-screen line as its own
 * event, so everything visible in one interval is joined (source order, duplicates from layered
 * outlines removed) and a client showing a single cue at a time never loses text.
 */
export function srtToCues(srt: string): SubtitleCue[] {
  const sorted = parseFragments(srt).sort((a, b) => a.startMs - b.startMs) // stable: keeps source order
  const fragments = closeOpenEnded(sorted).filter((f) => f.text.length > 0 && f.endMs > f.startMs)
  const boundaries = [...new Set(fragments.flatMap((f) => [f.startMs, f.endMs]))].sort((a, b) => a - b)

  const cues: SubtitleCue[] = []
  let active: Fragment[] = []
  let next = 0
  let totalChars = 0
  for (let i = 0; i + 1 < boundaries.length; i++) {
    const startMs = boundaries[i] as number
    const endMs = boundaries[i + 1] as number
    active = active.filter((f) => f.endMs > startMs)
    for (let f = fragments[next]; f && f.startMs === startMs; f = fragments[++next]) {
      if (active.length < MAX_SIMULTANEOUS) active.push(f)
    }
    if (active.length === 0) continue
    const text = [...new Set(active.map((f) => f.text))].join('\n')
    const last = cues.at(-1)
    if (last && last.endMs === startMs && last.text === text) {
      last.endMs = endMs
      continue
    }
    totalChars += text.length
    if (totalChars > MAX_TOTAL_CHARS) throw new SubtitleLimitError()
    cues.push({ startMs, endMs, text })
  }
  return cues
}

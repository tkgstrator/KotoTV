// ARIB captions of a recorded MPEG-TS -> one ASS file per caption language, rendered by aribb24.js's
// `ts2ass` CLI. The CLI has three limits this module works around by feeding it a small caption-only TS
// built from the scanned recording instead of the recording itself:
//   * it converts one language index per run and defaults to 0;
//   * a single undecodable statement aborts the run -> such statements are dropped beforehand;
//   * it always discards the final statement (which has no end time) -> a sentinel statement is appended,
//     which closes the real last caption and is discarded in its place.

import path from 'node:path'
import { type CaptionPes, scanCaptionPes } from '@server/lib/arib-caption-scan'
import type { SidecarSubtitle } from '@server/lib/encode-container'
import { logger } from '@server/lib/logger'
import { buildPat, buildPmt, TsWriter } from '@server/lib/ts-writer'
import {
  ARIBB24BrazilianInitialParserState,
  ARIBB24BrazilianJIS8Tokenizer,
  type ARIBB24CaptionManagement,
  type ARIBB24CaptionStatement,
  ARIBB24JapaneseInitialParserState,
  ARIBB24JapaneseJIS8Tokenizer,
  ARIBB24Parser,
  demuxDatagroup,
  demuxIndependentPES
} from 'aribb24.js'

const captionLogger = logger.child({ module: 'arib-captions' })

/** ts2ass refuses to run without a font name. */
const ASS_FONT = 'Noto Sans CJK JP'
const TS2ASS_TIMEOUT_MS = 120_000
const CLOCK = 90_000
const PTS_WRAP = 2 ** 33
/** How long a caption that is never cleared stays up, and the tolerated overlap with the file edges. */
const EDGE_SEC = 10

const PMT_PID = 0x100
const VIDEO_PID = 0x101
const CAPTION_PID = 0x102

type Statement = { timeSec: number; payload: Uint8Array; management: Uint8Array; visible: boolean }
export type CaptionTrack = { lang: number; language: string; statements: Statement[] }
/** `losses` counts everything the tracks lack or only approximate. */
export type CaptionPlan = { tracks: CaptionTrack[]; losses: number }

/** Decode like ts2ass will (throws when it would): is anything drawn, and can ASS text represent it? */
function inspectStatement(data: ARIBB24CaptionStatement, iso: string, tcs: number) {
  // UTF-8 captions (TCS 1) have no exported tokenizer: ts2ass decides, but nothing is verified.
  if (tcs === 1) return { visible: true, exact: false }
  if (tcs !== 0) throw new Error('reserved TCS')
  const brazilian = iso === 'por' || iso === 'spa'
  const tokenizer = brazilian
    ? new ARIBB24BrazilianJIS8Tokenizer()
    : new ARIBB24JapaneseJIS8Tokenizer({ usePUA: false })
  const state = brazilian ? ARIBB24BrazilianInitialParserState : ARIBB24JapaneseInitialParserState
  const tokens = new ARIBB24Parser(state).parse(tokenizer.tokenize(data))
  // ts2ass writes broadcaster-defined glyphs (DRCS) as a placeholder and skips bitmaps.
  const exact = !tokens.some((t) => t.tag === 'DRCS' || t.tag === 'Bitmap')
  return { visible: !exact || tokens.some((t) => t.tag === 'Character' && t.character.trim() !== ''), exact }
}

/** CRC-16/CCITT check over a data group (5-byte header, body, CRC); zero remainder means intact. */
function isIntactDatagroup(group: Uint8Array): boolean {
  const length = 5 + (((group[3] ?? 0) << 8) | (group[4] ?? 0)) + 2
  if (group.length < length) return false
  let crc = 0
  for (const byte of group.subarray(0, length)) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff
  }
  return crc === 0
}

function parseCaption({ pts, payload }: CaptionPes) {
  try {
    const pes = demuxIndependentPES(payload)
    const data = pes?.tag === 'Caption' ? demuxDatagroup(pes.data) : null
    return pes && data ? { pts, payload, data, intact: isIntactDatagroup(pes.data) } : null
  } catch {
    return null
  }
}

/** Group the statements of one caption stream by language; languages that never draw text are left out. */
export function planCaptionTracks(
  captions: readonly CaptionPes[],
  startTimeSec: number,
  durationSec: number | null
): CaptionPlan {
  const start = Math.round(startTimeSec * CLOCK)
  const maxSec = durationSec === null ? Number.POSITIVE_INFINITY : durationSec + EDGE_SEC
  const tracks = new Map<number, CaptionTrack>()
  const parsed = captions.map(parseCaption)
  let losses = parsed.filter((c) => !c?.intact).length
  // Statements that precede the first management data use that one: it is repeated every few seconds.
  let management: { data: ARIBB24CaptionManagement; payload: Uint8Array } | null = null
  for (const c of parsed) {
    if (!c?.intact || c.data.tag !== 'CaptionManagement') continue
    management = { data: c.data, payload: c.payload }
    break
  }
  for (const c of parsed) {
    if (!c) continue
    const { data, payload } = c
    if (data.tag === 'CaptionManagement') {
      if (c.intact) management = { data, payload }
      continue
    }
    const entry = management?.data.languages.find((l) => l.lang === data.lang)
    const ticks = (((c.pts - start) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP
    const timeSec = (ticks > PTS_WRAP / 2 ? ticks - PTS_WRAP : ticks) / CLOCK
    if (!management || !entry || timeSec < -EDGE_SEC || timeSec > maxSec) {
      losses += 1
      continue
    }
    try {
      const { visible, exact } = inspectStatement(data, entry.iso_639_language_code, entry.TCS)
      if (!exact) losses += 1
      let track = tracks.get(data.lang)
      if (!track) {
        const iso = entry.iso_639_language_code.toLowerCase()
        track = { lang: data.lang, language: /^[a-z]{3}$/.test(iso) ? iso : 'und', statements: [] }
        tracks.set(data.lang, track)
      }
      track.statements.push({ timeSec: Math.max(0, timeSec), payload, management: management.payload, visible })
    } catch {
      losses += 1
    }
  }
  const drawn = [...tracks.values()].filter((t) => t.statements.some((s) => s.visible)).sort((a, b) => a.lang - b.lang)
  return { tracks: drawn, losses }
}

const lastVisible = (track: CaptionTrack) => track.statements.filter((s) => s.visible).at(-1)

/** Caption-only TS for one language: timestamps start at 0, damage removed, sentinel appended. */
export function buildCaptionTs(track: CaptionTrack, durationSec: number | null): Uint8Array {
  const ts = new TsWriter()
  ts.section(0, buildPat(1, PMT_PID))
  ts.section(
    PMT_PID,
    buildPmt(1, VIDEO_PID, [
      { type: 0x02, pid: VIDEO_PID },
      { type: 0x06, pid: CAPTION_PID, componentTag: 0x30 }
    ])
  )
  // ts2ass measures caption times from the first audio / video timestamp.
  ts.pes(VIDEO_PID, 0xe0, 0, new Uint8Array(1))
  let management: Uint8Array | null = null
  const emit = (s: Statement, timeSec: number) => {
    const pts = Math.round(timeSec * CLOCK)
    if (s.management !== management) ts.pes(CAPTION_PID, 0xbd, pts, s.management)
    management = s.management
    ts.pes(CAPTION_PID, 0xbd, pts, s.payload)
  }
  for (const s of track.statements) emit(s, s.timeSec)
  const last = track.statements.at(-1)
  // ts2ass also takes the canvas size from the final statement, so the sentinel repeats a real caption.
  const sentinel = lastVisible(track)
  if (last && sentinel) {
    emit(sentinel, Math.max(last.timeSec, Math.min(last.timeSec + EDGE_SEC, durationSec ?? Number.POSITIVE_INFINITY)))
  }
  return ts.bytes()
}

const DIALOGUE_RE = /^(Dialogue: \d+),(\d+):(\d\d):(\d\d\.\d\d),(\d+):(\d\d):(\d\d\.\d\d),((?:[^,]*,){6})(.*)$/

function assTime(sec: number): string {
  const cs = Math.round(sec * 100)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${Math.floor(cs / 360_000)}:${pad(Math.floor(cs / 6000) % 60)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`
}

/** `dropped` counts dialogues with visible text that had no usable time range inside the file. */
export type NormalizedAss = { ass: string; lastStartSec: number; dropped: number }

/** Keep only dialogues with a valid, positive time range inside the file. Null when no text is left. */
export function normalizeAss(raw: string, durationSec: number | null): NormalizedAss | null {
  if (!/^PlayResX: [1-9]/m.test(raw) || !/^PlayResY: [1-9]/m.test(raw)) return null
  let lastStartSec = -1
  let dropped = 0
  const lines = raw.split(/\r?\n/).flatMap((line) => {
    if (!line.startsWith('Dialogue:')) return [line]
    const text = line.split(',').slice(9).join(',')
    const visible = text.replace(/\{[^}]*\}/g, '').trim() !== ''
    const m = DIALOGUE_RE.exec(line)
    const start = m ? Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]) : Number.NaN
    const rawEnd = m ? Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) : Number.NaN
    const end = Math.min(rawEnd, durationSec ?? Number.POSITIVE_INFINITY)
    if (!m || !(end - start >= 0.005)) {
      if (visible) dropped += 1
      return []
    }
    if (visible) lastStartSec = Math.max(lastStartSec, start)
    return [`${m[1]},${assTime(start)},${assTime(end)},${m[8]}${m[9]}`]
  })
  return lastStartSec < 0 ? null : { ass: `${lines.join('\n').trimEnd()}\n`, lastStartSec, dropped }
}

/** ts2ass is not in the package `exports`, so it is located next to the resolved entry point. */
export function resolveTs2ass(): string {
  return path.join(path.dirname(Bun.resolveSync('aribb24.js', import.meta.dir)), 'runtime/cli/bin/ts2ass.mjs')
}

/** Run ts2ass with the current Bun binary (the runtime images ship no Node). */
async function runTs2ass(input: string, output: string, lang: number, signal: AbortSignal): Promise<void> {
  const proc = Bun.spawn(
    [
      ...[process.execPath, resolveTs2ass(), '--input', input, '--output', output],
      ...['--language', String(lang), '--font', ASS_FONT]
    ],
    {
      cwd: path.dirname(input),
      env: { PATH: process.env.PATH ?? '' },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
      signal: AbortSignal.any([signal, AbortSignal.timeout(TS2ASS_TIMEOUT_MS)]),
      killSignal: 'SIGKILL'
    }
  )
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  signal.throwIfAborted()
  if (exitCode !== 0) throw new Error(`ts2ass exited ${exitCode}: ${stderr.trim().slice(-500)}`)
}

/** `complete` is true only when every announced caption stream was read and converted without any loss. */
export type CaptionExtraction = { tracks: SidecarSubtitle[]; complete: boolean }

export type CaptionExtractionInput = {
  inputPath: string
  /** Private, existing directory that receives the ASS files; the caller removes it. */
  workDir: string
  /** Source timestamp FFmpeg maps to 0 in its output. */
  startTimeSec: number | null
  durationSec: number | null
  /** Caption streams ffprobe reported; finding fewer means the scan missed some. */
  probedStreams: number
}

/** Convert one language. Returns false when the ASS lacks some of its captions; rejects without output. */
async function convertTrack(track: CaptionTrack, base: string, durationSec: number | null, signal: AbortSignal) {
  await Bun.write(`${base}.ts`, buildCaptionTs(track, durationSec))
  await runTs2ass(`${base}.ts`, `${base}.raw.ass`, track.lang, signal)
  const res = normalizeAss(await Bun.file(`${base}.raw.ass`).text(), durationSec)
  if (!res) throw new Error('ts2ass produced no dialogue')
  await Bun.write(`${base}.ass`, res.ass)
  const lastSec = lastVisible(track)?.timeSec ?? 0
  return res.dropped === 0 && Math.abs(res.lastStartSec - lastSec) < 0.05
}

/** Convert every caption stream and language that has dialogue. Rejects only when aborted. */
export async function extractAribCaptions(
  { inputPath, workDir, startTimeSec, durationSec, probedStreams }: CaptionExtractionInput,
  signal: AbortSignal
): Promise<CaptionExtraction> {
  const tracks: SidecarSubtitle[] = []
  let complete = true
  try {
    const { streams, lost, hasProgram } = await scanCaptionPes(inputPath, signal)
    complete = hasProgram && lost === 0 && streams.length >= probedStreams
    if (startTimeSec === null && streams.length > 0) throw new Error('source start time unknown')
    for (const { pid, captions } of streams) {
      const plan = planCaptionTracks(captions, startTimeSec ?? 0, durationSec)
      // An announced stream without any dialogue cannot be told apart from one we failed to read.
      if (plan.losses > 0 || plan.tracks.length === 0) complete = false
      for (const track of plan.tracks) {
        const base = path.join(workDir, `caption-${pid}-${track.lang}`)
        try {
          if (!(await convertTrack(track, base, durationSec, signal))) complete = false
          tracks.push({ path: `${base}.ass`, language: track.language })
        } catch (err) {
          signal.throwIfAborted()
          complete = false
          captionLogger.warn({ err, pid, lang: track.lang }, 'caption track conversion failed')
        }
      }
    }
    if (!complete) {
      const counts = { probedStreams, streams: streams.length, lost, converted: tracks.length }
      captionLogger.warn(counts, 'captions not verifiably complete')
    }
    return { tracks, complete }
  } catch (err) {
    signal.throwIfAborted()
    captionLogger.warn({ err }, 'caption extraction failed')
    return { tracks, complete: false }
  }
}

// Text subtitle tracks and cues of completed MKV recordings.
// FFmpeg has to demux the whole file to collect a subtitle track, so extraction is single-flight,
// limited to 2 processes with a bounded queue, cached per file version, and allowed to outlive the
// request that started it (the route answers 503 + Retry-After once the wait budget is spent).

import { stat } from 'node:fs/promises'
import { runFfmpegCapture } from '@server/lib/ffmpeg-capture'
import { type FfprobeJson, runFfprobeJson } from '@server/lib/ffprobe'
import { logger } from '@server/lib/logger'
import { srtToCues } from '@server/lib/subtitle-cues'
import type { SubtitleCue, SubtitleTrack } from '@server/schemas/recording-subtitles.dto'

const subtitleLogger = logger.child({ module: 'recording-subtitles' })

const PROBE_TIMEOUT_MS = 10_000
const EXTRACT_TIMEOUT_MS = 180_000
const EXTRACT_MAX_BYTES = 8 * 1024 * 1024
/** Below the server's 120s idle timeout and URLSession's default 60s request timeout. */
const REQUEST_WAIT_MS = 45_000

/** Bitmap codecs (PGS, DVD, DVB) and raw ARIB captions cannot be converted to text by FFmpeg alone. */
const TEXT_CODECS = new Set(['ass', 'ssa', 'subrip', 'srt', 'webvtt', 'mov_text', 'text'])

const PROBE_ARGS = [
  '-f',
  'matroska',
  '-select_streams',
  's',
  '-show_entries',
  'stream=index,codec_type,codec_name:stream_tags=language,title'
] as const

type SubtitleDeps = {
  ffprobe: (filePath: string) => Promise<FfprobeJson>
  extractSrt: (filePath: string, index: number) => Promise<string>
  requestWaitMs: number
}

const defaultDeps: SubtitleDeps = {
  ffprobe: (filePath) => runFfprobeJson(filePath, PROBE_ARGS, PROBE_TIMEOUT_MS),
  extractSrt: (filePath, index) =>
    runFfmpegCapture(buildSubtitleArgs(filePath, index), {
      timeoutMs: EXTRACT_TIMEOUT_MS,
      maxBytes: EXTRACT_MAX_BYTES
    }),
  requestWaitMs: REQUEST_WAIT_MS
}
let deps: SubtitleDeps = defaultDeps

/** `text` (not `srt`) as the encoder: the latter re-emits ASS styles as `<font>` / `{\an}` markup. */
export function buildSubtitleArgs(inputPath: string, index: number): string[] {
  return [
    ...['-hide_banner', '-nostdin', '-loglevel', 'error'],
    ...['-f', 'matroska', '-i', inputPath],
    ...['-map', `0:s:${index}`, '-c:s', 'text', '-f', 'srt', 'pipe:1']
  ]
}

/** Only the final MKV container carries text subtitles; `.ts` / `.mp4` recordings never do. */
export function mayHaveSubtitles(safePath: string): boolean {
  return /\.mkv$/i.test(safePath)
}

export function parseSubtitleTracks(json: FfprobeJson): SubtitleTrack[] {
  return (json.streams ?? [])
    .filter((s) => s.codec_type === undefined || s.codec_type === 'subtitle')
    .map((s, index) => ({ codec: s.codec_name ?? '', index, tags: s.tags }))
    .filter((s) => TEXT_CODECS.has(s.codec))
    .map(({ index, tags }) => ({ index, language: tags?.language ?? null, title: tags?.title ?? null }))
}

/**
 * Single-flight, bounded-concurrency LRU memo. Resolves to null on failure or a full queue;
 * failures are never cached.
 */
class BoundedMemo<T> {
  private readonly cache = new Map<string, T>()
  private readonly inFlight = new Map<string, Promise<T | null>>()
  private readonly waiters: Array<() => void> = []
  private active = 0

  constructor(
    private readonly what: string,
    private readonly limits: { concurrency: number; pending: number; entries: number }
  ) {}

  get(key: string, recordingId: string, load: () => Promise<T>): Promise<T | null> {
    const cached = this.cache.get(key)
    if (cached !== undefined) {
      this.store(key, cached) // LRU touch
      return Promise.resolve(cached)
    }
    const existing = this.inFlight.get(key)
    if (existing) return existing
    if (this.active >= this.limits.concurrency && this.waiters.length >= this.limits.pending) {
      subtitleLogger.warn({ recordingId, code: 'queue_full' }, `${this.what} rejected`)
      return Promise.resolve(null)
    }
    const run = this.run(key, recordingId, load).finally(() => {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key)
    })
    this.inFlight.set(key, run)
    return run
  }

  clear(): void {
    this.cache.clear()
    this.inFlight.clear()
  }

  private async run(key: string, recordingId: string, load: () => Promise<T>): Promise<T | null> {
    if (this.active >= this.limits.concurrency) await new Promise<void>((resolve) => this.waiters.push(resolve))
    else this.active++
    try {
      const value = await load()
      this.store(key, value)
      return value
    } catch (err) {
      const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown }
      subtitleLogger.warn({ recordingId, code: code ?? name ?? 'unknown' }, `${this.what} failed`)
      return null
    } finally {
      // Hand the slot straight to the next waiter so `active` never dips below the real count.
      const next = this.waiters.shift()
      if (next) next()
      else this.active--
    }
  }

  private store(key: string, value: T): void {
    this.cache.delete(key)
    this.cache.set(key, value)
    const oldest = this.cache.keys().next().value
    if (this.cache.size > this.limits.entries && oldest !== undefined) this.cache.delete(oldest)
  }
}

const trackMemo = new BoundedMemo<SubtitleTrack[]>('subtitle track probe', {
  concurrency: 4,
  pending: 32,
  entries: 256
})
const cueMemo = new BoundedMemo<SubtitleCue[]>('subtitle extraction', { concurrency: 2, pending: 8, entries: 16 })

/** Identity of one file version; null when the file vanished. */
async function fileKey(recordingId: string, safePath: string): Promise<string | null> {
  try {
    const info = await stat(safePath)
    return `${recordingId}|${safePath}|${info.size}|${Math.trunc(info.mtimeMs)}`
  } catch {
    return null
  }
}

/** Text subtitle tracks of a recording file (already resolved to a safe real path); null on failure. */
export async function probeSubtitleTracks(recordingId: string, safePath: string): Promise<SubtitleTrack[] | null> {
  if (!mayHaveSubtitles(safePath)) return []
  const key = await fileKey(recordingId, safePath)
  if (!key) return null
  return trackMemo.get(key, recordingId, async () => parseSubtitleTracks(await deps.ffprobe(safePath)))
}

/**
 * Cues of one track listed by `probeSubtitleTracks`. Null on failure or once the wait budget is
 * spent, in which case extraction continues and a retry picks up its result.
 */
export async function loadSubtitleCues(
  recordingId: string,
  safePath: string,
  index: number
): Promise<SubtitleCue[] | null> {
  const key = await fileKey(recordingId, safePath)
  if (!key) return null
  const cues = cueMemo.get(`${key}|${index}`, recordingId, async () =>
    srtToCues(await deps.extractSrt(safePath, index))
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deps.requestWaitMs)
  })
  try {
    return await Promise.race([cues, budget])
  } finally {
    clearTimeout(timer)
  }
}

export function _setSubtitleDepsForTests(next: Partial<SubtitleDeps> | null): void {
  deps = next ? { ...defaultDeps, ...next } : defaultDeps
  trackMemo.clear()
  cueMemo.clear()
}

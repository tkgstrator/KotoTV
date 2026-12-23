// Audio track probing for recordings (completed `.ts`/`.mp4`/`.mkv` and in-progress `.tmp.ts`).
// - ffprobe runs through the shared timeout-safe runner, bounded by a semaphore (4) with
//   single-flight dedupe and a bounded LRU cache (stat key for completed files, 15s TTL in-progress).
// - ISDB-T dual-mono detection never assumes ordinary stereo / 5.1 is dual-mono.
// - mirakc EPG `audios[].componentType === 0x02` is a best-effort hint that never blocks the probe.

import { stat } from 'node:fs/promises'
import { env } from '@server/lib/config'
import { type FfprobeJson, type FfprobeStream, runFfprobeJson } from '@server/lib/ffprobe'
import { logger } from '@server/lib/logger'
import type { MirakcProgram } from '@server/schemas/channel.dto'
import type { AudioTrack } from '@server/schemas/recording.dto'

const probeLogger = logger.child({ module: 'media-probe' })

const PROBE_TIMEOUT_MS = 10_000
const EPG_TIMEOUT_MS = 3_000
const MAX_CONCURRENT_PROBES = 4
const CACHE_MAX_ENTRIES = 256
const IN_PROGRESS_TTL_MS = 15_000
/** ARIB STD-B10 component_type for dual-mono (1/0+1/0). */
export const ARIB_DUAL_MONO_COMPONENT_TYPE = 0x02

const PROBE_ARGS = [
  '-select_streams',
  'a',
  '-show_entries',
  'stream=index,codec_name,channels,channel_layout:stream_tags=language,title:stream_disposition=default,dub,original,comment,visual_impaired'
] as const

export type EpgAudio = NonNullable<MirakcProgram['audios']>[number]

type ProbeDeps = {
  ffprobe: (filePath: string) => Promise<FfprobeJson>
  fetchEpgAudios: (programId: string) => Promise<EpgAudio[] | null>
}

async function fetchEpgAudiosFromMirakc(programId: string): Promise<EpgAudio[] | null> {
  if (env.MIRAKC_MOCK_STREAM || !/^\d{1,20}$/.test(programId)) return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), EPG_TIMEOUT_MS)
  try {
    const res = await fetch(`${env.MIRAKC_URL}/api/programs/${programId}`, { signal: controller.signal })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const body = (await res.json()) as { audios?: unknown }
    return Array.isArray(body.audios) ? (body.audios as EpgAudio[]) : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

const defaultDeps: ProbeDeps = {
  ffprobe: (filePath) => runFfprobeJson(filePath, PROBE_ARGS, PROBE_TIMEOUT_MS),
  fetchEpgAudios: fetchEpgAudiosFromMirakc
}
let deps: ProbeDeps = defaultDeps

// ---------------------------------------------------------------------------
// Parsing & dual-mono detection
// ---------------------------------------------------------------------------

const DUAL_MONO_TITLE_RE = /二カ国語|二か国語|dual[-_\s]?mono/i

/** Pure ISDB-T dual-mono classifier for one probed audio stream. */
export function isDualMonoStream(stream: FfprobeStream, epgAudio?: EpgAudio | null): boolean {
  const channels = typeof stream.channels === 'number' ? stream.channels : 0
  const layout = stream.channel_layout ?? ''
  const language = stream.tags?.language
  const title = stream.tags?.title ?? ''
  if (/dual/i.test(layout)) return true
  if (channels === 2 && typeof language === 'string' && language.includes(',')) return true
  if (channels === 2 && (stream.disposition?.dub === 1 || DUAL_MONO_TITLE_RE.test(title))) return true
  return epgAudio?.componentType === ARIB_DUAL_MONO_COMPONENT_TYPE
}

/** Map ffprobe JSON (audio streams only) to API tracks; `index` is the audio-relative `-map 0:a:N`. */
export function parseAudioTracks(json: FfprobeJson, epgAudios?: readonly EpgAudio[] | null): AudioTrack[] {
  const streams = (json.streams ?? []).filter((s) => s.codec_type === undefined || s.codec_type === 'audio')
  return streams.map((s, i) => ({
    index: i,
    streamIndex: typeof s.index === 'number' && s.index >= 0 ? s.index : i,
    codec: typeof s.codec_name === 'string' ? s.codec_name : 'unknown',
    language: s.tags?.language ?? null,
    title: s.tags?.title ?? null,
    channels: typeof s.channels === 'number' && s.channels >= 0 ? s.channels : 0,
    channelLayout: s.channel_layout ?? null,
    isDualMono: isDualMonoStream(s, epgAudios?.[i] ?? null)
  }))
}

/** True when `audioTrackIndex` is out of range of a successful probe (null probe = best-effort ok). */
export function isAudioTrackIndexInvalid(tracks: readonly AudioTrack[] | null, audioTrackIndex: number): boolean {
  if (tracks === null) return false
  return audioTrackIndex > 0 && audioTrackIndex >= tracks.length
}

/** `-dual_mono_mode` is only valid for AAC: enable when the track is AAC or the probe is unavailable. */
export function shouldEnableAacDualMono(tracks: readonly AudioTrack[] | null, audioTrackIndex: number): boolean {
  const track = tracks?.[audioTrackIndex]
  return !track || track.codec === 'aac'
}

// ---------------------------------------------------------------------------
// Semaphore, single-flight and LRU cache
// ---------------------------------------------------------------------------

type CacheEntry = { tracks: AudioTrack[]; expiresAt: number | null }
const cache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<AudioTrack[] | null>>()
let activeProbes = 0
const waiters: Array<() => void> = []

async function withProbeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeProbes >= MAX_CONCURRENT_PROBES) await new Promise<void>((resolve) => waiters.push(resolve))
  else activeProbes++
  try {
    return await fn()
  } finally {
    const next = waiters.shift()
    if (next) next()
    else activeProbes--
  }
}

function cacheGet(key: string): AudioTrack[] | null {
  const entry = cache.get(key)
  if (!entry) return null
  if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
    cache.delete(key)
    return null
  }
  cache.delete(key)
  cache.set(key, entry) // LRU touch
  return entry.tracks
}

function cacheSet(key: string, entry: CacheEntry): void {
  cache.delete(key)
  cache.set(key, entry)
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

export type ProbeOptions = {
  /** Recording schedule's program id (mirakc program id) for the EPG dual-mono hint. */
  programId?: string | null
}

/**
 * Probe the audio tracks of a recording file (already resolved to a safe real path).
 * Returns null when ffprobe fails (callers treat audio selection as best-effort).
 */
export async function probeRecordingAudioTracks(
  recordingId: string,
  safePath: string,
  inProgress: boolean,
  opts: ProbeOptions = {}
): Promise<AudioTrack[] | null> {
  let key: string
  if (inProgress) {
    key = `${recordingId}|tmp|${safePath}`
  } else {
    try {
      const st = await stat(safePath)
      key = `${recordingId}|${safePath}|${st.size}|${Math.trunc(st.mtimeMs)}`
    } catch {
      return null
    }
  }

  const cached = cacheGet(key)
  if (cached) return cached
  const existing = inFlight.get(key)
  if (existing) return existing

  const run = withProbeSlot(async (): Promise<AudioTrack[] | null> => {
    const epgPromise = opts.programId ? deps.fetchEpgAudios(opts.programId).catch(() => null) : null
    let json: FfprobeJson
    try {
      json = await deps.ffprobe(safePath)
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code
      probeLogger.warn({ recordingId, code: typeof code === 'string' ? code : 'unknown' }, 'audio track probe failed')
      return null
    }
    const tracks = parseAudioTracks(json, epgPromise ? await epgPromise : null)
    cacheSet(key, { tracks, expiresAt: inProgress ? Date.now() + IN_PROGRESS_TTL_MS : null })
    return tracks
  })
  inFlight.set(key, run)
  try {
    return await run
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key)
  }
}

/** Drop every cached probe of a recording (deleted / re-encoded). */
export function invalidateProbeCache(recordingId: string): void {
  for (const key of [...cache.keys()]) if (key.startsWith(`${recordingId}|`)) cache.delete(key)
}

export function _setMediaProbeDepsForTests(next: Partial<ProbeDeps> | null): void {
  deps = next ? { ...defaultDeps, ...next } : defaultDeps
  cache.clear()
  inFlight.clear()
}

export function _mediaProbeStateForTests() {
  return { cacheSize: cache.size, inFlight: inFlight.size, activeProbes, waiting: waiters.length }
}

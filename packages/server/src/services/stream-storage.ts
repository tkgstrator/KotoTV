// Disk helpers for stream sessions: persistent VOD HLS cache layout (per audio variant), JSON
// `.complete` source fingerprints, LRU eviction, chase output dirs, orphan cleanup and the periodic
// HLS tmpfs size + RECORDINGS_DIR free-space monitor (low disk sacrifices chase sessions first).

import { readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { audioVariantSuffix } from '@server/lib/ffmpeg-audio'
import { logger } from '@server/lib/logger'
import type { AudioSelection, DualMonoMode } from '@server/services/recording-types'
import { checkRecordingDiskSpace } from '@server/services/recording-writer'

const storageLogger = logger.child({ module: 'stream-storage' })

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VARIANT_SUFFIX_RE = /_a(\d+)_(both|main|sub)$/
export const VOD_COMPLETE_MARKER = '.complete'
const HLS_SIZE_WARN_BYTES = 400 * 1024 * 1024

// ---------------------------------------------------------------------------
// Layout: `.hls-cache/<recordingId>[_a<idx>_<mode>]` and `.hls-chase/<transcodeId>`
// ---------------------------------------------------------------------------

export function vodCacheRoot(): string {
  return path.join(env.RECORDINGS_DIR, '.hls-cache')
}

export function chaseRoot(): string {
  return path.join(env.RECORDINGS_DIR, '.hls-chase')
}

/** Exact cache directory NAME for a recording audio variant (default `(0, 'both')` -> `recordingId`). */
export function vodCacheDirName(recordingId: string, audio?: Partial<AudioSelection>): string {
  return `${recordingId}${audioVariantSuffix(audio)}`
}

/** Absolute path of a cache directory NAME (never pass a raw recordingId of a non-default variant). */
export function vodCacheDirFor(dirName: string): string {
  return path.join(vodCacheRoot(), dirName)
}

export function chaseDirFor(transcodeId: string): string {
  return path.join(chaseRoot(), transcodeId)
}

/** Split a cache directory name back into `{ recordingId, audio }`. */
export function parseCacheDirName(dirName: string): { recordingId: string; audio: AudioSelection } {
  const m = VARIANT_SUFFIX_RE.exec(dirName)
  if (!m) return { recordingId: dirName, audio: { audioTrackIndex: 0, dualMonoMode: 'both' } }
  return {
    recordingId: dirName.slice(0, m.index),
    audio: { audioTrackIndex: Number.parseInt(m[1] ?? '0', 10), dualMonoMode: (m[2] ?? 'both') as DualMonoMode }
  }
}

export function recordingIdFromCacheDirName(dirName: string): string {
  return parseCacheDirName(dirName).recordingId
}

// ---------------------------------------------------------------------------
// `.complete` fingerprint markers
// ---------------------------------------------------------------------------

export type VodFingerprint = { file: string; size: number; mtimeMs: number }

/** Stat the source media file; null when it cannot be stat'ed (callers then skip fingerprint checks). */
export async function computeVodFingerprint(filePath: string): Promise<VodFingerprint | null> {
  try {
    const st = await stat(filePath)
    return { file: filePath, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) }
  } catch {
    return null
  }
}

export function serializeVodMarker(fp: VodFingerprint | null): string {
  return fp ? JSON.stringify({ v: 2, ...fp }) : new Date().toISOString()
}

/**
 * A JSON (Phase 2) marker must match `expected` exactly; a missing / unverifiable caller fingerprint never
 * matches a JSON marker (fail closed: re-transcode). Legacy non-JSON (Phase 1) markers are always accepted.
 */
export function vodMarkerMatches(markerText: string, expected: VodFingerprint | null | undefined): boolean {
  const text = markerText.trim()
  if (!text.startsWith('{')) return true
  if (!expected) return false
  try {
    const parsed = JSON.parse(text) as Partial<VodFingerprint> & { v?: number }
    return (
      parsed.v === 2 &&
      parsed.file === expected.file &&
      parsed.size === expected.size &&
      parsed.mtimeMs === expected.mtimeMs
    )
  } catch {
    return false
  }
}

/** True when a finished VOD HLS transcode (marker + playlist) for `dirName` matches the source. */
export async function isVodCacheComplete(dirName: string, expected?: VodFingerprint | null): Promise<boolean> {
  const dir = vodCacheDirFor(dirName)
  const marker = Bun.file(path.join(dir, VOD_COMPLETE_MARKER))
  const [hasMarker, hasPlaylist] = await Promise.all([
    marker.exists(),
    Bun.file(path.join(dir, 'playlist.m3u8')).exists()
  ])
  if (!hasMarker || !hasPlaylist) return false
  try {
    return vodMarkerMatches(await marker.text(), expected)
  } catch {
    return false
  }
}

export async function rmDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true })
  } catch (err) {
    storageLogger.warn({ dir, err }, 'failed to remove session dir')
  }
}

/** Remove every cache variant of a recording (`<id>` and `<id>_a*`). */
export async function removeAllVodCacheVariants(recordingId: string): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(vodCacheRoot())
  } catch {
    return
  }
  const matches = entries.filter((name) => name === recordingId || name.startsWith(`${recordingId}_a`))
  await Promise.all(matches.map((name) => rmDir(vodCacheDirFor(name))))
}

export async function dirSizeBytes(dir: string): Promise<number> {
  let files: string[]
  try {
    files = await readdir(dir)
  } catch {
    return 0
  }
  const sizes = await Promise.all(
    files.map(async (name) => {
      try {
        return (await stat(path.join(dir, name))).size
      } catch {
        return 0
      }
    })
  )
  return sizes.reduce((sum, sz) => sum + sz, 0)
}

/**
 * LRU-evict idle VOD cache directories while the cache exceeds VOD_CACHE_MAX_GB.
 * Directories whose exact NAME is protected (active or booting sessions) are never evicted.
 */
export async function evictVodCacheIfNeeded(
  protectedDirs: ReadonlySet<string> | ((dirName: string) => boolean)
): Promise<void> {
  const isProtected = typeof protectedDirs === 'function' ? protectedDirs : (n: string) => protectedDirs.has(n)
  const root = vodCacheRoot()
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return
  }

  const maxBytes = env.VOD_CACHE_MAX_GB * 1024 * 1024 * 1024
  const items: Array<{ name: string; dir: string; mtimeMs: number; size: number }> = []
  await Promise.all(
    entries.map(async (name) => {
      const dir = path.join(root, name)
      try {
        const st = await stat(dir)
        if (!st.isDirectory()) return
        items.push({ name, dir, mtimeMs: st.mtimeMs, size: await dirSizeBytes(dir) })
      } catch {
        // ignore disappeared entries
      }
    })
  )

  let totalBytes = items.reduce((sum, item) => sum + item.size, 0)
  if (totalBytes <= maxBytes) return

  for (const item of items.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (totalBytes <= maxBytes) break
    if (isProtected(item.name)) continue
    await rmDir(item.dir)
    totalBytes -= item.size
    storageLogger.info(
      { cacheDir: item.name, freedMB: Math.round(item.size / 1024 / 1024) },
      'evicted LRU VOD HLS cache directory'
    )
  }
}

async function removeOrphans(root: string, activeDirNames: ReadonlySet<string>): Promise<number> {
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return 0
  }
  const orphans = entries.filter((name) => UUID_RE.test(name) && !activeDirNames.has(name))
  await Promise.all(
    orphans.map(async (name) => {
      const dir = path.join(root, name)
      try {
        await rm(dir, { recursive: true, force: true })
        storageLogger.info({ dir }, 'cleaned orphan stream session dir')
      } catch (err) {
        storageLogger.warn({ dir, err }, 'failed to remove orphan stream session dir')
      }
    })
  )
  return orphans.length
}

/** Remove leftover live (`HLS_DIR/<uuid>`) and chase (`.hls-chase/<uuid>`) dirs no session owns. */
export async function cleanOrphanSessions(activeDirNames: ReadonlySet<string>): Promise<void> {
  const [live, chase] = await Promise.all([
    removeOrphans(env.HLS_DIR, activeDirNames),
    removeOrphans(chaseRoot(), activeDirNames)
  ])
  if (live + chase > 0) storageLogger.info({ live, chase }, 'orphan stream dir cleanup complete')
}

// ---------------------------------------------------------------------------
// Periodic monitor: HLS tmpfs size + RECORDINGS_DIR headroom (chase eviction)
// ---------------------------------------------------------------------------

let sizeMonitorTimer: ReturnType<typeof setInterval> | null = null
let lowDiskHandler: (() => Promise<void> | void) | null = null

/** Register the chase-first eviction callback invoked when RECORDINGS_DIR headroom runs low. */
export function setChaseLowDiskHandler(fn: (() => Promise<void> | void) | null): void {
  lowDiskHandler = fn
}

/** Bytes required to start / keep chase playback (0 when RECORDING_MIN_FREE_MB disables the check). */
export function chaseRequiredFreeBytes(): number {
  if (env.RECORDING_MIN_FREE_MB <= 0) return 0
  return (env.RECORDING_MIN_FREE_MB + env.CHASE_FREE_MARGIN_MB) * 1024 * 1024
}

/** Headroom check for chase playback; true when allowed. */
export async function hasChaseHeadroom(): Promise<boolean> {
  const required = chaseRequiredFreeBytes()
  if (required <= 0) return true
  return (await checkRecordingDiskSpace(env.RECORDINGS_DIR, required)).ok
}

async function checkHlsDirSize(): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(env.HLS_DIR)
  } catch {
    return
  }
  let totalBytes = 0
  await Promise.all(
    entries.map(async (name) => {
      totalBytes += await dirSizeBytes(path.join(env.HLS_DIR, name))
    })
  )
  const totalMB = Math.round(totalBytes / 1024 / 1024)
  if (totalBytes > HLS_SIZE_WARN_BYTES) {
    storageLogger.warn(
      { totalMB, limitMB: Math.round(HLS_SIZE_WARN_BYTES / 1024 / 1024) },
      'HLS_DIR approaching tmpfs capacity limit'
    )
  } else {
    storageLogger.debug({ totalMB }, 'HLS_DIR size check OK')
  }
}

/** Run one RECORDINGS_DIR headroom check; on low disk invoke the chase eviction handler. */
export async function checkChaseHeadroomOnce(): Promise<void> {
  if (!lowDiskHandler || (await hasChaseHeadroom())) return
  storageLogger.warn(
    { requiredMB: Math.round(chaseRequiredFreeBytes() / 1024 / 1024) },
    'RECORDINGS_DIR low on space — killing chase sessions to protect recordings'
  )
  try {
    await lowDiskHandler()
  } catch (err) {
    storageLogger.warn({ err }, 'chase low-disk handler failed')
  }
}

export function startSizeMonitor(): void {
  if (sizeMonitorTimer !== null) return
  sizeMonitorTimer = setInterval(() => {
    void checkHlsDirSize()
    void checkChaseHeadroomOnce()
  }, 60_000)
  sizeMonitorTimer.unref?.()
}

export function stopSizeMonitor(): void {
  if (sizeMonitorTimer === null) return
  clearInterval(sizeMonitorTimer)
  sizeMonitorTimer = null
}

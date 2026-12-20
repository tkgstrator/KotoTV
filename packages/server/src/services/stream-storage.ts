// Disk helpers for stream sessions: persistent VOD HLS cache layout, LRU eviction,
// orphan live-session cleanup and the HLS tmpfs size monitor.

import { readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'

const storageLogger = logger.child({ module: 'stream-storage' })

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const VOD_COMPLETE_MARKER = '.complete'
const HLS_SIZE_WARN_BYTES = 400 * 1024 * 1024

export function vodCacheRoot(): string {
  return path.join(env.RECORDINGS_DIR, '.hls-cache')
}

export function vodCacheDirFor(recordingId: string): string {
  return path.join(vodCacheRoot(), recordingId)
}

/** True when a finished VOD HLS transcode (marker + playlist) exists on disk for the recording. */
export async function isVodCacheComplete(recordingId: string): Promise<boolean> {
  const dir = vodCacheDirFor(recordingId)
  const [marker, playlist] = await Promise.all([
    Bun.file(path.join(dir, VOD_COMPLETE_MARKER)).exists(),
    Bun.file(path.join(dir, 'playlist.m3u8')).exists()
  ])
  return marker && playlist
}

export async function rmDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true })
  } catch (err) {
    storageLogger.warn({ dir, err }, 'failed to remove session dir')
  }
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
 * Directories whose recordingId is in `protectedIds` (active or booting sessions) are never evicted.
 */
export async function evictVodCacheIfNeeded(
  protectedIds: ReadonlySet<string> | ((recordingId: string) => boolean)
): Promise<void> {
  const isProtected = typeof protectedIds === 'function' ? protectedIds : (id: string) => protectedIds.has(id)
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

  const evictable = items.sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const item of evictable) {
    if (totalBytes <= maxBytes) break
    if (isProtected(item.name)) continue
    await rmDir(item.dir)
    totalBytes -= item.size
    storageLogger.info(
      { recordingId: item.name, freedMB: Math.round(item.size / 1024 / 1024) },
      'evicted LRU VOD HLS cache directory'
    )
  }
}

/** Remove leftover per-session live HLS directories that no in-memory session owns (run once at startup). */
export async function cleanOrphanSessions(activeDirNames: ReadonlySet<string>): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(env.HLS_DIR)
  } catch {
    return
  }

  const orphans = entries.filter((name) => UUID_RE.test(name) && !activeDirNames.has(name))
  if (orphans.length === 0) return

  await Promise.all(
    orphans.map(async (name) => {
      const dir = path.join(env.HLS_DIR, name)
      try {
        await rm(dir, { recursive: true, force: true })
        storageLogger.info({ dir }, 'cleaned orphan HLS session dir')
      } catch (err) {
        storageLogger.warn({ dir, err }, 'failed to remove orphan HLS session dir')
      }
    })
  )

  storageLogger.info({ count: orphans.length }, 'orphan HLS cleanup complete')
}

let sizeMonitorTimer: ReturnType<typeof setInterval> | null = null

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

export function startSizeMonitor(): void {
  if (sizeMonitorTimer !== null) return
  sizeMonitorTimer = setInterval(() => {
    void checkHlsDirSize()
  }, 60_000)
  sizeMonitorTimer.unref?.()
}

export function stopSizeMonitor(): void {
  if (sizeMonitorTimer === null) return
  clearInterval(sizeMonitorTimer)
  sizeMonitorTimer = null
}

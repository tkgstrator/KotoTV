// File-system side of startup crash recovery (split from recording-recovery.ts): locate a
// schedule's final / `.tmp.ts` artifacts, align + salvage them, and sweep abandoned temp files.
// Never deletes a non-empty temp recording.

import { readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { deriveFinalRecordingPath, RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPath } from '@server/lib/recording-files'
import { isActiveTempFile } from '@server/services/recording-thumbnail'
import { alignTsFileToPacketBoundary } from '@server/services/recording-writer'

export const TMP_TS_RE = /\.tmp\.ts$/i
export const ANY_TMP_MEDIA_RE = /\.tmp\.(ts|mp4|mkv)$/i

const recLogger = logger.child({ module: 'recording-recovery' })

export type RecordingLike = { id: string; startedAt: Date; filePath: string | null; tempFilePath: string | null }

export type Artifacts = { finalPath: string | null; tmpPath: string | null }

export async function listRecordingDir(): Promise<string[]> {
  try {
    return await readdir(env.RECORDINGS_DIR)
  } catch {
    return []
  }
}

/** Locate a schedule's final file (checked first) and `.tmp.ts`, via DB paths then the legacy `_<id8>_` glob. */
export async function locateArtifacts(
  scheduleId: string,
  rec: RecordingLike | null,
  entries: string[]
): Promise<Artifacts> {
  const tag = `_${scheduleId.slice(0, 8)}_`
  const legacy = entries.filter((n) => n.includes(tag)).map((n) => path.join(env.RECORDINGS_DIR, n))
  const finals = [
    rec?.filePath ?? null,
    rec?.tempFilePath ? deriveFinalRecordingPath(rec.tempFilePath) : null,
    ...legacy.filter((p) => RECORDING_MEDIA_EXT_RE.test(p) && !ANY_TMP_MEDIA_RE.test(p))
  ]
  let finalPath: string | null = null
  for (const candidate of new Set(finals)) {
    if (!candidate || ANY_TMP_MEDIA_RE.test(candidate)) continue
    const safe = await resolveSafeRecordingPath(candidate, {
      allowedExts: RECORDING_MEDIA_EXT_RE,
      requireNonEmpty: true
    })
    if (safe && !ANY_TMP_MEDIA_RE.test(safe)) {
      finalPath = safe
      break
    }
  }
  let tmpPath: string | null = null
  for (const candidate of new Set([rec?.tempFilePath ?? null, ...legacy.filter((p) => TMP_TS_RE.test(p))])) {
    if (!candidate) continue
    const safe = await resolveSafeRecordingPath(candidate, { allowedExts: TMP_TS_RE })
    if (safe) {
      tmpPath = safe
      break
    }
  }
  return { finalPath, tmpPath }
}

export async function alignIfTs(filePath: string): Promise<number> {
  if (/\.ts$/i.test(filePath)) return alignTsFileToPacketBoundary(filePath)
  return (await stat(filePath)).size
}

/** Prefer an existing final file; else align + rename a non-empty `.tmp.ts`; else remove confirmed-empty tmp. */
export async function salvageArtifacts(
  art: Artifacts
): Promise<{ path: string; size: number; adopted: boolean } | null> {
  if (art.finalPath) {
    try {
      const size = await alignIfTs(art.finalPath)
      if (size > 0) return { path: art.finalPath, size, adopted: true }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  if (art.tmpPath) {
    let size: number
    try {
      size = await alignTsFileToPacketBoundary(art.tmpPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      // Preserve the temp file on I/O errors — never unlink a potentially recoverable recording.
      throw err
    }
    if (size > 0) {
      const finalPath = deriveFinalRecordingPath(art.tmpPath)
      await rename(art.tmpPath, finalPath)
      return { path: finalPath, size, adopted: false }
    }
    await rm(art.tmpPath, { force: true }).catch(() => {})
  }
  return null
}

/** Remove abandoned `.tmp.jpg` and empty `.tmp.ts`; NEVER delete a non-empty temp recording. */
export async function sweepTempFiles(protectedTmp: Set<string>): Promise<void> {
  const entries = await listRecordingDir()
  const realDir = await realpath(env.RECORDINGS_DIR).catch(() => env.RECORDINGS_DIR)
  for (const name of entries) {
    const fullPath = path.join(env.RECORDINGS_DIR, name)
    const realPath = path.join(realDir, name)
    if (name.endsWith('.tmp.jpg')) {
      if (isActiveTempFile(fullPath) || isActiveTempFile(realPath)) continue
      await rm(fullPath, { force: true }).catch(() => {})
      recLogger.info({ name }, 'removed leftover temporary thumbnail file')
      continue
    }
    if (!ANY_TMP_MEDIA_RE.test(name) || protectedTmp.has(realPath) || protectedTmp.has(fullPath)) continue
    const st = await stat(fullPath).catch(() => null)
    if (!st?.isFile()) continue
    if (st.size === 0) {
      await rm(fullPath, { force: true }).catch(() => {})
      recLogger.info({ name }, 'removed empty temporary recording file')
    } else {
      recLogger.warn({ name, size: st.size }, 'unreferenced non-empty temp recording left on disk')
    }
  }
}

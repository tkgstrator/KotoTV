// Persisted server-wide settings (`server_settings` key/value table) with an in-memory cache.
//  * `getEncodeConcurrency()` is a synchronous hot-path read: the cached DB value, or
//    `env.ENCODE_CONCURRENCY` when the row is unset / corrupted / not loaded yet.
//  * Loads are single-flight and fenced by `writeVersion`, so a slow read can never clobber a
//    concurrent write. Writes are serialized so PostgreSQL and the cache never diverge.
//  * Must not import encode-queue.ts (keeps the module graph acyclic).

import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { ENCODE_CONCURRENCY_MAX, ENCODE_CONCURRENCY_MIN } from '@server/schemas/encode-settings.dto'

const settingsLogger = logger.child({ module: 'server-settings' })

export const ENCODE_CONCURRENCY_KEY = 'encode_concurrency'

/** `null` = unset in DB → fall back to `env.ENCODE_CONCURRENCY`. */
let cachedEncodeConcurrency: number | null = null
let loaded = false
let loadPromise: Promise<void> | null = null
let writeVersion = 0
/** Serialization chain for writes; never rejects. */
let writeQueue: Promise<unknown> = Promise.resolve()

function isValidEncodeConcurrency(n: number): boolean {
  return Number.isInteger(n) && n >= ENCODE_CONCURRENCY_MIN && n <= ENCODE_CONCURRENCY_MAX
}

/** Strict decimal parse of a stored value; corrupted / out-of-range values yield `null`. */
export function parseEncodeConcurrency(raw: string): number | null {
  const trimmed = raw.trim()
  const n = Number(trimmed)
  if (/^\d+$/.test(trimmed) && isValidEncodeConcurrency(n) && String(n) === trimmed) return n
  settingsLogger.warn({ raw }, 'ignoring invalid stored encode_concurrency; using env fallback')
  return null
}

/** (Re)load settings from PostgreSQL. Single-flight; rejects on DB failure (retryable). */
export function loadServerSettings(): Promise<void> {
  if (loadPromise) return loadPromise
  const versionAtStart = writeVersion
  const p: Promise<void> = prisma.serverSetting
    .findUnique({ where: { key: ENCODE_CONCURRENCY_KEY } })
    .then((row) => {
      // A write (or reset) landed while we were reading: its value is newer, keep it.
      if (writeVersion !== versionAtStart) return
      cachedEncodeConcurrency = row ? parseEncodeConcurrency(row.value) : null
      loaded = true
    })
    .finally(() => {
      // Cleared on failure too, so transient DB errors are retried by the next caller.
      if (loadPromise === p) loadPromise = null
    })
  loadPromise = p
  return p
}

export async function ensureServerSettingsLoaded(): Promise<void> {
  if (loaded) return
  await loadServerSettings()
}

export function isServerSettingsLoaded(): boolean {
  return loaded
}

/** Effective max concurrent encode jobs (synchronous; never touches the DB). */
export function getEncodeConcurrency(): number {
  return cachedEncodeConcurrency ?? env.ENCODE_CONCURRENCY
}

/**
 * Persist a new encode concurrency and update the cache. Writes are serialized, so concurrent
 * callers apply in call order and the last one wins in both PostgreSQL and memory.
 */
export function setEncodeConcurrency(value: number): Promise<{ concurrency: number; previous: number }> {
  if (!isValidEncodeConcurrency(value)) {
    return Promise.reject(
      new RangeError(`encode concurrency must be an integer in ${ENCODE_CONCURRENCY_MIN}..${ENCODE_CONCURRENCY_MAX}`)
    )
  }
  const run = async () => {
    // Best effort so `previous` reflects the persisted value; a failed load falls back to env.
    await ensureServerSettingsLoaded().catch(() => {})
    const previous = getEncodeConcurrency()
    await prisma.serverSetting.upsert({
      where: { key: ENCODE_CONCURRENCY_KEY },
      create: { key: ENCODE_CONCURRENCY_KEY, value: String(value) },
      update: { value: String(value) }
    })
    writeVersion += 1
    cachedEncodeConcurrency = value
    loaded = true
    settingsLogger.info({ concurrency: value, previous }, 'encode concurrency updated')
    return { concurrency: value, previous }
  }
  const result = writeQueue.then(run)
  writeQueue = result.catch(() => {})
  return result
}

/** Test helper: drop the cache so the next read falls back to env / reloads from the DB. */
export function _resetServerSettingsForTests(): void {
  cachedEncodeConcurrency = null
  loaded = false
  loadPromise = null
  writeVersion += 1
}

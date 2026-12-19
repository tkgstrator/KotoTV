import { env } from '@server/lib/config'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'

type WindowEntry = {
  count: number
  resetAt: number
}

const MAX_BUCKETS = 10_000
const windows = new Map<string, WindowEntry>()

function pruneExpired(now: number): void {
  if (windows.size < MAX_BUCKETS) return
  for (const [k, entry] of windows) {
    if (entry.resetAt <= now) {
      windows.delete(k)
    }
  }
  // If still full under flood, evict oldest entries
  if (windows.size >= MAX_BUCKETS) {
    let toDrop = Math.floor(MAX_BUCKETS / 4)
    for (const k of windows.keys()) {
      windows.delete(k)
      if (--toDrop <= 0) break
    }
  }
}

export function extractClientKey(c: Context): string {
  if (env.TRUST_PROXY) {
    const xff = c.req.header('x-forwarded-for')
    if (xff) {
      const first = xff.split(',')[0]?.trim()
      if (first) return first
    }
    const realIp = c.req.header('x-real-ip')?.trim()
    if (realIp) return realIp
  }
  return c.req.header('x-client-key')?.trim() || 'direct'
}

export function assertRateLimit(params: { bucket: string; key: string; limit: number; windowMs: number }): void {
  const now = Date.now()
  pruneExpired(now)

  const compositeKey = `${params.bucket}:${params.key}`
  const existing = windows.get(compositeKey)
  if (!existing || existing.resetAt <= now) {
    windows.set(compositeKey, { count: 1, resetAt: now + params.windowMs })
    return
  }

  existing.count += 1
  if (existing.count > params.limit) {
    throw new HTTPException(429, { message: 'too many requests; please try again later' })
  }
}

export function resetRateLimitsForTests(): void {
  windows.clear()
}

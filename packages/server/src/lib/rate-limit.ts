import { isIP } from 'node:net'
import { env, trustedProxyCidrs } from '@server/lib/config'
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

// ---------------------------------------------------------------------------
// IP parsing & CIDR matching
// ---------------------------------------------------------------------------

/** Trim, strip `[...]` brackets and an IPv4-mapped IPv6 prefix; returns null for anything that is not an IP. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null
  let value = raw.trim()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value)
  if (mapped?.[1]) value = mapped[1]
  return isIP(value) === 0 ? null : value
}

function ipv4ToBigInt(ip: string): bigint {
  return ip.split('.').reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n)
}

function ipv6ToBigInt(ip: string): bigint | null {
  let text = ip.split('%')[0] ?? ''
  const v4Tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text)
  if (v4Tail?.[1]) {
    const v4 = ipv4ToBigInt(v4Tail[1])
    text = `${text.slice(0, -v4Tail[1].length)}${((v4 >> 16n) & 0xffffn).toString(16)}:${(v4 & 0xffffn).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  if (groups.length !== 8) return null
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(Number.parseInt(g || '0', 16)), 0n)
}

function toBigInt(ip: string): { version: 4 | 6; value: bigint } | null {
  const family = isIP(ip)
  if (family === 4) return { version: 4, value: ipv4ToBigInt(ip) }
  if (family === 6) {
    const value = ipv6ToBigInt(ip)
    return value === null ? null : { version: 6, value }
  }
  return null
}

/** True when `ip` falls inside any of the IPv4/IPv6 `cidrs` (a bare address is treated as /32 or /128). */
export function isIpInCidrs(ip: string, cidrs: readonly string[]): boolean {
  const target = toBigInt(normalizeIp(ip) ?? '')
  if (!target) return false
  const maxBits = target.version === 4 ? 32 : 128
  for (const cidr of cidrs) {
    const [rawBase = '', rawBits] = cidr.trim().split('/')
    const base = toBigInt(normalizeIp(rawBase) ?? '')
    if (!base || base.version !== target.version) continue
    const bits = rawBits === undefined ? maxBits : Number(rawBits)
    if (!Number.isInteger(bits) || bits < 0 || bits > maxBits) continue
    const shift = BigInt(maxBits - bits)
    if (target.value >> shift === base.value >> shift) return true
  }
  return false
}

/**
 * Pick the client from the right end of X-Forwarded-For: `parts[parts.length - trustedHops]`.
 * Returns null (caller falls back to the socket IP) when the chain is shorter than the hop count
 * or the selected entry is not a valid IP — never clamps to the (spoofable) leftmost entry.
 */
export function extractRightmostUntrustedXff(xffHeader: string, trustedHops: number): string | null {
  const parts = xffHeader
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (trustedHops < 1 || parts.length < trustedHops) return null
  return normalizeIp(parts[parts.length - trustedHops])
}

/** Peer address of the TCP connection, as exposed by Bun's `server.requestIP` through `c.env`. */
function resolveSocketIp(c: Context): string | null {
  try {
    const server = c.env as { requestIP?: (r: Request) => { address?: string } | null } | undefined
    return normalizeIp(server?.requestIP?.(c.req.raw)?.address)
  } catch {
    return null
  }
}

export function extractClientKey(c: Context): string {
  const socketIp = resolveSocketIp(c)
  const fallback = socketIp ?? 'unknown'
  if (!env.TRUST_PROXY) return fallback

  if (trustedProxyCidrs.length > 0 && (!socketIp || !isIpInCidrs(socketIp, trustedProxyCidrs))) {
    return fallback
  }
  const xff = c.req.header('x-forwarded-for')
  if (!xff) return fallback
  return extractRightmostUntrustedXff(xff, env.TRUSTED_PROXY_HOPS) ?? fallback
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

// Webhook SSRF / DNS-rebinding protection: URL normalization, IPv4/IPv6 blocklist (incl. embedded
// IPv4 forms) and an IP-pinned POST. The validated IP is the one that is connected to, on EVERY
// attempt (retries re-resolve + re-validate), with SNI/Host kept on the original hostname and no
// redirect following.

import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'

export class WebhookBlockedError extends Error {
  override name = 'WebhookBlockedError'
  constructor(public readonly code: string) {
    super(code)
  }
}

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'metadata.azure.internal',
  'metadata.packet.net'
])

// ---------------------------------------------------------------------------
// IP parsing + classification
// ---------------------------------------------------------------------------

export function parseIpv4(raw: string): number | null {
  if (!net.isIPv4(raw)) return null
  const p = raw.split('.').map(Number)
  return (((p[0] ?? 0) << 24) | ((p[1] ?? 0) << 16) | ((p[2] ?? 0) << 8) | (p[3] ?? 0)) >>> 0
}

/** Expand an IPv6 literal (zone id stripped, embedded IPv4 tail supported) to 8 x uint16. */
export function parseIpv6(raw: string): number[] | null {
  let s = raw.split('%')[0] ?? ''
  if (!net.isIPv6(s)) return null
  const tail = s.slice(s.lastIndexOf(':') + 1)
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail)
    if (v4 === null) return null
    s = `${s.slice(0, s.lastIndexOf(':') + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`
  }
  const halves = s.split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0
  if (fill < 0 || (halves.length === 1 && left.length !== 8)) return null
  const groups = [...left, ...Array<string>(fill).fill('0'), ...right].map((g) => Number.parseInt(g, 16))
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null
}

const ip4 = (a: number, b: number, c: number, d: number) => ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
const inV4 = (n: number, base: number, bits: number) => n >>> (32 - bits) === base >>> (32 - bits)

const ALWAYS_BLOCKED_V4: ReadonlyArray<[number, number]> = [
  [ip4(0, 0, 0, 0), 8],
  [ip4(169, 254, 0, 0), 16], // link-local + AWS/GCP/Azure metadata 169.254.169.254
  [ip4(100, 100, 100, 200), 32], // Alibaba metadata
  [ip4(224, 0, 0, 0), 4], // multicast
  [ip4(240, 0, 0, 0), 4] // reserved + broadcast
]
const PRIVATE_V4: ReadonlyArray<[number, number]> = [
  [ip4(10, 0, 0, 0), 8],
  [ip4(172, 16, 0, 0), 12],
  [ip4(192, 168, 0, 0), 16],
  [ip4(127, 0, 0, 0), 8],
  [ip4(100, 64, 0, 0), 10] // CGNAT
]

function isBlockedV4(n: number, allowPrivate: boolean): boolean {
  if (ALWAYS_BLOCKED_V4.some(([base, bits]) => inV4(n, base, bits))) return true
  return !allowPrivate && PRIVATE_V4.some(([base, bits]) => inV4(n, base, bits))
}

function isBlockedV6(g: number[], allowPrivate: boolean): boolean {
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0)
  if (zeros(0, 8)) return true // ::
  if (zeros(0, 7) && g[7] === 1) return !allowPrivate // ::1
  if (zeros(0, 5) && g[5] === 0xffff) return isBlockedV4((((g[6] ?? 0) << 16) | (g[7] ?? 0)) >>> 0, allowPrivate)
  if (zeros(0, 6)) return true // IPv4-compatible ::/96
  const g0 = g[0] ?? 0
  const g1 = g[1] ?? 0
  if (g0 === 0x64 && g1 === 0xff9b && (zeros(2, 6) || g[2] === 1)) return true // NAT64 64:ff9b::/96, 64:ff9b:1::/48
  if (g0 === 0x2002) return true // 6to4
  if (g0 === 0x2001 && g1 === 0) return true // Teredo
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return true // link-local, multicast
  if (g0 === 0xfd00 && g1 === 0x0ec2 && zeros(2, 7) && g[7] === 0x254) return true // AWS IMDS (IPv6)
  return !allowPrivate && ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfec0) // ULA, site-local
}

/** True when `ip` must not be contacted. Unparseable input is blocked. */
export function isBlockedIp(ip: string, allowPrivateNetworks: boolean): boolean {
  const v4 = parseIpv4(ip)
  if (v4 !== null) return isBlockedV4(v4, allowPrivateNetworks)
  const v6 = parseIpv6(ip)
  return v6 === null ? true : isBlockedV6(v6, allowPrivateNetworks)
}

// ---------------------------------------------------------------------------
// URL validation + DNS resolution
// ---------------------------------------------------------------------------

function bareHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

/** Normalize + statically validate a webhook URL (no DNS). Throws WebhookBlockedError. */
export function validateWebhookUrl(rawUrl: string, allowPrivateNetworks: boolean): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new WebhookBlockedError('invalid_url')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new WebhookBlockedError('unsupported_protocol')
  if (url.username || url.password) throw new WebhookBlockedError('credentials_in_url')
  const host = bareHostname(url)
  if (!host) throw new WebhookBlockedError('empty_hostname')
  if (METADATA_HOSTNAMES.has(host.toLowerCase())) throw new WebhookBlockedError('metadata_hostname')
  if (net.isIP(host) !== 0 && isBlockedIp(host, allowPrivateNetworks)) throw new WebhookBlockedError('blocked_ip')
  return url
}

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>

const defaultLookup: LookupFn = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true })

export type PinnedTarget = { address: string; family: 4 | 6 }

/** Resolve DNS and require EVERY returned address to be allowed; returns the first one as the pin. */
export async function resolvePinnedTarget(
  url: URL,
  allowPrivateNetworks: boolean,
  lookup: LookupFn = defaultLookup
): Promise<PinnedTarget> {
  const host = bareHostname(url)
  const literal = net.isIP(host)
  const addrs = literal ? [{ address: host, family: literal }] : await lookup(host)
  if (addrs.length === 0) throw new WebhookBlockedError('dns_empty')
  if (addrs.some((a) => isBlockedIp(a.address, allowPrivateNetworks))) throw new WebhookBlockedError('blocked_ip')
  const first = addrs[0] as { address: string; family: number }
  return { address: first.address, family: net.isIPv6(first.address) ? 6 : 4 }
}

// ---------------------------------------------------------------------------
// IP-pinned POST
// ---------------------------------------------------------------------------

export type PostPinnedOptions = {
  url: URL
  body: string
  timeoutMs: number
  signal?: AbortSignal
  allowPrivateNetworks: boolean
  lookup?: LookupFn
}

export type PostPinnedResult = { status: number; retryAfter: string | null }

/** Exported for tests: the exact connection options used for a pinned request. */
export function buildPinnedRequestOptions(url: URL, target: PinnedTarget, bodyBytes: number): https.RequestOptions {
  const host = bareHostname(url)
  return {
    host: target.address,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    family: target.family,
    method: 'POST',
    path: `${url.pathname}${url.search}`,
    agent: false,
    headers: {
      Host: url.host,
      'Content-Type': 'application/json',
      'Content-Length': String(bodyBytes),
      'User-Agent': 'KotoTV'
    },
    // SNI + certificate verification use the hostname, never the pinned IP (omitted for IP literals).
    ...(url.protocol === 'https:' && net.isIP(host) === 0 ? { servername: host } : {})
  }
}

function namedError(name: string, code: string): Error & { code: string } {
  return Object.assign(new Error(code), { name, code })
}

/** Settle with `work`, or reject with TimeoutError at `deadline` / AbortError on `signal` (whichever first). */
function raceDeadline<T>(work: Promise<T>, deadline: number, signal: AbortSignal | undefined): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => done(() => reject(namedError('AbortError', 'ABORT_ERR')))
    const timer = setTimeout(() => done(() => reject(namedError('TimeoutError', 'ETIMEDOUT'))), deadline - Date.now())
    function done(settle: () => void): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      settle()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => done(() => resolve(value)),
      (err) => done(() => reject(err))
    )
  })
}

/**
 * Resolve + validate, then POST to the validated IP. Re-run for every attempt (DNS rebinding safe).
 * ONE deadline (`timeoutMs` from the call) bounds DNS resolution AND the HTTP exchange together.
 */
export async function postPinnedWebhook(opts: PostPinnedOptions): Promise<PostPinnedResult> {
  const { url, body, timeoutMs, signal, allowPrivateNetworks } = opts
  const deadline = Date.now() + timeoutMs
  if (signal?.aborted) throw namedError('AbortError', 'ABORT_ERR')
  const target = await raceDeadline(resolvePinnedTarget(url, allowPrivateNetworks, opts.lookup), deadline, signal)
  // Re-check before opening the socket: the lookup may have consumed the budget or raced an abort.
  if (signal?.aborted) throw namedError('AbortError', 'ABORT_ERR')
  const remainingMs = deadline - Date.now()
  if (remainingMs <= 0) throw namedError('TimeoutError', 'ETIMEDOUT')
  const payload = Buffer.from(body, 'utf8')
  const requestOptions = buildPinnedRequestOptions(url, target, payload.byteLength)
  const lib = url.protocol === 'https:' ? https : http
  return new Promise<PostPinnedResult>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => fail(namedError('AbortError', 'ABORT_ERR'))
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      req.destroy()
      reject(err)
    }
    const req = lib.request(requestOptions, (res) => {
      if (settled) return
      settled = true
      cleanup()
      const ra = res.headers['retry-after']
      resolve({ status: res.statusCode ?? 0, retryAfter: Array.isArray(ra) ? (ra[0] ?? null) : (ra ?? null) })
      res.destroy() // never read the body; also releases the socket (agent: false)
    })
    req.on('error', (err) => fail(err))
    timer = setTimeout(() => fail(namedError('TimeoutError', 'ETIMEDOUT')), remainingMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    req.end(payload)
  })
}

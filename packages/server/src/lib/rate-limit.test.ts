import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { env, trustedProxyCidrs } from '@server/lib/config'
import {
  assertRateLimit,
  extractClientKey,
  extractRightmostUntrustedXff,
  isIpInCidrs,
  normalizeIp,
  resetRateLimitsForTests
} from '@server/lib/rate-limit'
import { Hono } from 'hono'

const mutableEnv = env as { TRUST_PROXY: boolean; TRUSTED_PROXY_HOPS: number }
const mutableCidrs = trustedProxyCidrs as string[]

const app = new Hono().get('/key', (c) => c.text(extractClientKey(c)))

async function keyFor(headers: Record<string, string>, socketIp: string | null = '203.0.113.5'): Promise<string> {
  const server = socketIp === null ? undefined : { requestIP: () => ({ address: socketIp }) }
  const res = await app.request('/key', { headers }, server)
  return res.text()
}

const original = {
  trust: mutableEnv.TRUST_PROXY,
  hops: mutableEnv.TRUSTED_PROXY_HOPS,
  cidrs: [...mutableCidrs]
}

beforeEach(() => {
  mutableEnv.TRUST_PROXY = false
  mutableEnv.TRUSTED_PROXY_HOPS = 1
  mutableCidrs.length = 0
  resetRateLimitsForTests()
})

afterEach(() => {
  mutableEnv.TRUST_PROXY = original.trust
  mutableEnv.TRUSTED_PROXY_HOPS = original.hops
  mutableCidrs.length = 0
  mutableCidrs.push(...original.cidrs)
})

describe('extractClientKey with TRUST_PROXY=false', () => {
  test('ignores x-client-key, x-forwarded-for and x-real-ip', async () => {
    const key = await keyFor({ 'x-client-key': 'evil', 'x-forwarded-for': '1.1.1.1', 'x-real-ip': '2.2.2.2' })
    expect(key).toBe('203.0.113.5')
  })

  test('isolates clients per socket IP', async () => {
    expect(await keyFor({}, '198.51.100.1')).toBe('198.51.100.1')
    expect(await keyFor({}, '198.51.100.2')).toBe('198.51.100.2')
  })

  test('falls back to "unknown" without a socket address', async () => {
    expect(await keyFor({ 'x-client-key': 'evil' }, null)).toBe('unknown')
  })

  test('falls back to "unknown" when requestIP throws', async () => {
    const res = await app.request(
      '/key',
      {},
      {
        requestIP: () => {
          throw new Error('boom')
        }
      }
    )
    expect(await res.text()).toBe('unknown')
  })

  test('normalizes IPv4-mapped IPv6 socket address', async () => {
    expect(await keyFor({}, '::ffff:198.51.100.7')).toBe('198.51.100.7')
  })
})

describe('extractClientKey with TRUST_PROXY=true', () => {
  beforeEach(() => {
    mutableEnv.TRUST_PROXY = true
  })

  test('hops=1 uses the last XFF entry, defeating a spoofed leading entry', async () => {
    expect(await keyFor({ 'x-forwarded-for': '6.6.6.6, 198.51.100.9' })).toBe('198.51.100.9')
  })

  test('hops=2 uses the second-to-last entry', async () => {
    mutableEnv.TRUSTED_PROXY_HOPS = 2
    expect(await keyFor({ 'x-forwarded-for': '6.6.6.6, 198.51.100.9, 10.0.0.1' })).toBe('198.51.100.9')
  })

  test('falls back to the socket IP when the chain is shorter than hops (never index 0)', async () => {
    mutableEnv.TRUSTED_PROXY_HOPS = 2
    expect(await keyFor({ 'x-forwarded-for': '6.6.6.6' })).toBe('203.0.113.5')
  })

  test('falls back to the socket IP on an invalid XFF entry', async () => {
    expect(await keyFor({ 'x-forwarded-for': '6.6.6.6, not-an-ip' })).toBe('203.0.113.5')
  })

  test('ignores x-real-ip and x-client-key', async () => {
    expect(await keyFor({ 'x-real-ip': '2.2.2.2', 'x-client-key': 'evil' })).toBe('203.0.113.5')
  })

  test('normalizes IPv4-mapped IPv6 from XFF', async () => {
    expect(await keyFor({ 'x-forwarded-for': '::ffff:1.2.3.4' })).toBe('1.2.3.4')
  })

  test('TRUSTED_PROXY_CIDRS rejects XFF from an untrusted peer', async () => {
    mutableCidrs.push('10.0.0.0/8')
    expect(await keyFor({ 'x-forwarded-for': '1.2.3.4' }, '203.0.113.5')).toBe('203.0.113.5')
    expect(await keyFor({ 'x-forwarded-for': '1.2.3.4' }, null)).toBe('unknown')
  })

  test('TRUSTED_PROXY_CIDRS accepts XFF from a trusted peer', async () => {
    mutableCidrs.push('10.0.0.0/8', 'fd00::/8')
    expect(await keyFor({ 'x-forwarded-for': '1.2.3.4' }, '10.1.2.3')).toBe('1.2.3.4')
    expect(await keyFor({ 'x-forwarded-for': '1.2.3.4' }, 'fd12::1')).toBe('1.2.3.4')
  })
})

describe('ip helpers', () => {
  test('normalizeIp', () => {
    expect(normalizeIp('::ffff:1.2.3.4')).toBe('1.2.3.4')
    expect(normalizeIp(' [2001:db8::1] ')).toBe('2001:db8::1')
    expect(normalizeIp('999.1.1.1')).toBeNull()
    expect(normalizeIp('')).toBeNull()
    expect(normalizeIp(undefined)).toBeNull()
  })

  test('isIpInCidrs for IPv4 and IPv6', () => {
    expect(isIpInCidrs('192.168.1.5', ['192.168.0.0/16'])).toBe(true)
    expect(isIpInCidrs('192.169.1.5', ['192.168.0.0/16'])).toBe(false)
    expect(isIpInCidrs('1.2.3.4', ['1.2.3.4'])).toBe(true)
    expect(isIpInCidrs('2001:db8::1', ['2001:db8::/32'])).toBe(true)
    expect(isIpInCidrs('2001:db9::1', ['2001:db8::/32'])).toBe(false)
    expect(isIpInCidrs('::ffff:10.0.0.1', ['10.0.0.0/8'])).toBe(true)
    expect(isIpInCidrs('10.0.0.1', ['2001:db8::/32'])).toBe(false)
    expect(isIpInCidrs('10.0.0.1', ['10.0.0.0/33', 'garbage'])).toBe(false)
  })

  test('extractRightmostUntrustedXff', () => {
    expect(extractRightmostUntrustedXff('a, 1.1.1.1, 2.2.2.2', 1)).toBe('2.2.2.2')
    expect(extractRightmostUntrustedXff('1.1.1.1, 2.2.2.2', 3)).toBeNull()
    expect(extractRightmostUntrustedXff('', 1)).toBeNull()
  })
})

describe('assertRateLimit', () => {
  test('throws 429 once the limit is exceeded', () => {
    const params = { bucket: 't', key: 'k', limit: 2, windowMs: 60_000 }
    assertRateLimit(params)
    assertRateLimit(params)
    expect(() => assertRateLimit(params)).toThrow()
  })
})

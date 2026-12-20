import { afterEach, describe, expect, test } from 'bun:test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { isBlockedIp, postPinnedWebhook, validateWebhookUrl, WebhookBlockedError } from '@server/services/webhook-ssrf'

describe('isBlockedIp', () => {
  const always = [
    '0.0.0.0',
    '169.254.169.254',
    '100.100.100.200',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    'fe80::1',
    'ff02::1',
    'fd00:ec2::254',
    '64:ff9b::7f00:1', // NAT64
    '64:ff9b::a9fe:a9fe',
    '64:ff9b:1::1',
    '2002:7f00:1::', // 6to4
    '2001:0:4136:e378:8000:63bf:3fff:fdd2', // Teredo
    '::ffff:169.254.169.254', // IPv4-mapped
    '::ffff:a9fe:a9fe',
    '::7f00:1', // IPv4-compatible
    '::169.254.169.254'
  ]
  const privateOnly = [
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '127.0.0.1',
    '100.64.0.1',
    '::1',
    'fc00::1',
    'fd12::1',
    '::ffff:10.0.0.1',
    '::ffff:7f00:1'
  ]
  const publicIps = ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']

  test('always-blocked ranges stay blocked even when private networks are allowed', () => {
    for (const ip of always) {
      expect([ip, isBlockedIp(ip, false)]).toEqual([ip, true])
      expect([ip, isBlockedIp(ip, true)]).toEqual([ip, true])
    }
  })

  test('private ranges are blocked by default and opt-in allowed', () => {
    for (const ip of privateOnly) {
      expect([ip, isBlockedIp(ip, false)]).toEqual([ip, true])
      expect([ip, isBlockedIp(ip, true)]).toEqual([ip, false])
    }
  })

  test('public addresses are allowed; unparseable input fails closed', () => {
    for (const ip of publicIps) expect([ip, isBlockedIp(ip, false)]).toEqual([ip, false])
    expect(isBlockedIp('not-an-ip', true)).toBe(true)
  })
})

describe('validateWebhookUrl', () => {
  const code = (raw: string, allow = false) => {
    try {
      validateWebhookUrl(raw, allow)
      return 'ok'
    } catch (err) {
      return err instanceof WebhookBlockedError ? err.code : 'other'
    }
  }
  test('rejects bad schemes, credentials, metadata hosts and blocked literals', () => {
    expect(code('ftp://example.com/x')).toBe('unsupported_protocol')
    expect(code('https://user:pw@example.com/x')).toBe('credentials_in_url')
    expect(code('http://metadata.google.internal/x')).toBe('metadata_hostname')
    expect(code('http://169.254.169.254/latest')).toBe('blocked_ip')
    expect(code('http://[::ffff:169.254.169.254]/')).toBe('blocked_ip')
    expect(code('http://[64:ff9b::a00:1]/')).toBe('blocked_ip')
    expect(code('http://192.168.1.5/hook')).toBe('blocked_ip')
    expect(code('http://192.168.1.5/hook', true)).toBe('ok')
    expect(code('http://169.254.169.254/', true)).toBe('blocked_ip')
    expect(code('not a url')).toBe('invalid_url')
    expect(code('https://hooks.example.com/a')).toBe('ok')
  })
})

describe('postPinnedWebhook', () => {
  let server: http.Server | null = null
  afterEach(() => {
    server?.close()
    server = null
  })
  const listen = (handler: http.RequestListener) =>
    new Promise<number>((resolve) => {
      server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve((server?.address() as AddressInfo).port))
    })

  test('connects to the validated IP, keeps Host/User-Agent on the hostname, and does not follow redirects', async () => {
    let seen: http.IncomingHttpHeaders = {}
    let hits = 0
    const port = await listen((req, res) => {
      hits++
      seen = req.headers
      req.resume()
      res.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere', 'Retry-After': '7' }).end()
    })
    const url = new URL(`http://hook.example.test:${port}/path?x=1`)
    const res = await postPinnedWebhook({
      url,
      body: '{"a":1}',
      timeoutMs: 2000,
      allowPrivateNetworks: true,
      lookup: async (host) => {
        expect(host).toBe('hook.example.test')
        return [{ address: '127.0.0.1', family: 4 }]
      }
    })
    expect(res).toEqual({ status: 302, retryAfter: '7' })
    expect(hits).toBe(1)
    expect(seen.host).toBe(`hook.example.test:${port}`)
    expect(seen['content-type']).toBe('application/json')
    expect(seen['user-agent']).toBe('KotoTV')
  })

  test('rejects when ANY resolved address is blocked (DNS rebinding) or resolution is empty', async () => {
    const base = { url: new URL('http://rebind.example.test/'), body: '{}', timeoutMs: 500, allowPrivateNetworks: true }
    await expect(
      postPinnedWebhook({
        ...base,
        lookup: async () => [
          { address: '8.8.8.8', family: 4 },
          { address: '169.254.169.254', family: 4 }
        ]
      })
    ).rejects.toBeInstanceOf(WebhookBlockedError)
    await expect(postPinnedWebhook({ ...base, lookup: async () => [] })).rejects.toBeInstanceOf(WebhookBlockedError)
    await expect(
      postPinnedWebhook({
        ...base,
        allowPrivateNetworks: false,
        lookup: async () => [{ address: '10.0.0.1', family: 4 }]
      })
    ).rejects.toBeInstanceOf(WebhookBlockedError)
  })

  test('times out a hung endpoint with a sanitized TimeoutError', async () => {
    const port = await listen(() => {})
    const err = await postPinnedWebhook({
      url: new URL(`http://127.0.0.1:${port}/`),
      body: '{}',
      timeoutMs: 50,
      allowPrivateNetworks: true
    }).catch((e) => e)
    expect(err.name).toBe('TimeoutError')
  })

  test('one shared deadline covers DNS resolution: a hung lookup times out', async () => {
    const started = Date.now()
    const err = await postPinnedWebhook({
      url: new URL('http://slow-dns.example.test/'),
      body: '{}',
      timeoutMs: 50,
      allowPrivateNetworks: true,
      lookup: () => new Promise(() => {}) // never resolves
    }).catch((e) => e)
    expect(err.name).toBe('TimeoutError')
    expect(Date.now() - started).toBeLessThan(1000)
  })

  test('DNS time is deducted from the HTTP budget (no fresh timeout after a slow lookup)', async () => {
    const port = await listen(() => {}) // hung endpoint
    const started = Date.now()
    const err = await postPinnedWebhook({
      url: new URL(`http://hook.example.test:${port}/`),
      body: '{}',
      timeoutMs: 150,
      allowPrivateNetworks: true,
      lookup: async () => {
        await new Promise((r) => setTimeout(r, 120))
        return [{ address: '127.0.0.1', family: 4 }]
      }
    }).catch((e) => e)
    expect(err.name).toBe('TimeoutError')
    // Separate budgets would take >= 120 + 150ms; one shared deadline ends near 150ms.
    expect(Date.now() - started).toBeLessThan(250)
  })

  test('an abort during DNS resolution rejects promptly and never opens a socket', async () => {
    let hits = 0
    const port = await listen((_req, res) => {
      hits++
      res.end()
    })
    const ac = new AbortController()
    const pending = postPinnedWebhook({
      url: new URL(`http://hook.example.test:${port}/`),
      body: '{}',
      timeoutMs: 5000,
      signal: ac.signal,
      allowPrivateNetworks: true,
      lookup: async () => {
        await new Promise((r) => setTimeout(r, 50))
        return [{ address: '127.0.0.1', family: 4 }]
      }
    }).catch((e) => e)
    setTimeout(() => ac.abort(), 10)
    expect((await pending).name).toBe('AbortError')
    await new Promise((r) => setTimeout(r, 80))
    expect(hits).toBe(0)
  })

  test('an already-aborted signal rejects before DNS lookup', async () => {
    let lookups = 0
    const ac = new AbortController()
    ac.abort()
    const err = await postPinnedWebhook({
      url: new URL('http://hook.example.test/'),
      body: '{}',
      timeoutMs: 1000,
      signal: ac.signal,
      allowPrivateNetworks: true,
      lookup: async () => {
        lookups++
        return [{ address: '127.0.0.1', family: 4 }]
      }
    }).catch((e) => e)
    expect(err.name).toBe('AbortError')
    expect(lookups).toBe(0)
  })
})

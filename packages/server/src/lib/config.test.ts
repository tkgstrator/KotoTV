import { describe, expect, test } from 'bun:test'
import { EnvSchema } from '@server/lib/config'

const parse = (extra: Record<string, string>) =>
  EnvSchema.safeParse({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db', ...extra })
const ACCESS = {
  CF_ACCESS_TEAM_DOMAIN: 'family.cloudflareaccess.com',
  CF_ACCESS_AUD: 'ab'.repeat(32),
  CF_ACCESS_AUTHORIZE_URL: 'https://login.example.com/api/auth/access/authorize'
}
const OTP = {
  EMAIL_OTP_CF_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
  EMAIL_OTP_CF_API_TOKEN: 'test-token-0123456789',
  EMAIL_OTP_HMAC_KEY: 'cd'.repeat(32)
}

describe('Cloudflare Access settings', () => {
  test('are off when unset or empty', () => {
    const empty = Object.fromEntries(Object.keys(ACCESS).map((key) => [key, '']))
    for (const extra of [{}, empty]) expect(parse(extra).data?.CF_ACCESS_AUD).toBeUndefined()
    expect(parse({}).success).toBe(true)
  })

  test.each([
    'family.cloudflareaccess.com',
    'https://Family.cloudflareaccess.com/'
  ])('accept team domain %s', (value) => {
    expect(parse({ ...ACCESS, CF_ACCESS_TEAM_DOMAIN: value }).data?.CF_ACCESS_TEAM_DOMAIN).toBe(
      'family.cloudflareaccess.com'
    )
  })

  test.each(Object.keys(ACCESS))('reject a set without %s', (key) => {
    const result = parse({ ...ACCESS, [key]: '' })
    expect(result.error?.issues.map((i) => i.path[0])).toEqual([key])
  })

  test.each([
    ['CF_ACCESS_TEAM_DOMAIN', 'evil.example'],
    ['CF_ACCESS_TEAM_DOMAIN', 'evil.example/.cloudflareaccess.com'],
    ['CF_ACCESS_TEAM_DOMAIN', 'http://family.cloudflareaccess.com'],
    ['CF_ACCESS_AUD', 'too-short'],
    ['CF_ACCESS_AUTHORIZE_URL', 'http://login.example.com/api/auth/access/authorize'],
    ['CF_ACCESS_AUTHORIZE_URL', 'https://login.example.com/'],
    ['CF_ACCESS_AUTHORIZE_URL', 'https://login.example.com:8443/api/auth/access/authorize'],
    ['CF_ACCESS_AUTHORIZE_URL', 'https://user@login.example.com/api/auth/access/authorize'],
    ['CF_ACCESS_AUTHORIZE_URL', 'https://login.example.com/api/auth/access/authorize?x=1']
  ])('reject %s=%s without echoing it', (key, value) => {
    const result = parse({ ...ACCESS, [key]: value })
    expect(result.success).toBe(false)
    expect(JSON.stringify(result.error?.issues)).not.toContain(value)
  })
})

describe('EMAIL_OTP_AUTO_PROVISION', () => {
  test('defaults to false and requires email OTP', () => {
    expect(parse(OTP).data?.EMAIL_OTP_AUTO_PROVISION).toBe(false)
    expect(parse({ ...OTP, EMAIL_OTP_AUTO_PROVISION: 'true' }).data?.EMAIL_OTP_AUTO_PROVISION).toBe(true)
    expect(parse({ EMAIL_OTP_AUTO_PROVISION: 'false' }).success).toBe(true)
    expect(parse({ EMAIL_OTP_AUTO_PROVISION: 'true' }).success).toBe(false)
  })
})

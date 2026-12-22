import { describe, expect, test } from 'bun:test'
import { NormalizedEmailSchema } from '@server/schemas/auth.dto'

describe('email normalization', () => {
  test('accepts one bare address and lowercases it', () => {
    expect(NormalizedEmailSchema.parse('  Family.One+tv@Example.COM ')).toBe('family.one+tv@example.com')
  })

  test.each([
    'a@example.com,b@example.com',
    'Family <a@example.com>',
    'a@example.com\r\nBcc: b@example.com',
    'a b@example.com',
    'a@@example.com',
    'a@localhost',
    'a@-example.com',
    'a.@example.com',
    'あ@example.com',
    '\u212Aoto@example.com',
    `${'a'.repeat(65)}@example.com`,
    ''
  ])('rejects %j', (value) => {
    expect(NormalizedEmailSchema.safeParse(value).success).toBe(false)
  })
})

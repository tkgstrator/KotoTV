import { describe, expect, test } from 'bun:test'
import { buildEmailPatch, emailFieldMode, emailUpdateError, isValidEmail } from '@/lib/user-email'

const member = { role: 'member' as const, disabled: false, email: 'family@example.com' }
const memberWithoutEmail = { ...member, email: null }
const admin = { role: 'admin' as const, disabled: false, email: null }

describe('emailFieldMode', () => {
  test('only active, already-saved members are editable', () => {
    expect(emailFieldMode(member, 'member')).toBe('editable')
    expect(emailFieldMode(memberWithoutEmail, 'member')).toBe('editable')
    expect(emailFieldMode(admin, 'admin')).toBe('admin')
    expect(emailFieldMode(admin, 'member')).toBe('admin-demotion')
  })

  test('promotion announces the clear only when there is an email to lose', () => {
    expect(emailFieldMode(member, 'admin')).toBe('cleared-by-promotion')
    expect(emailFieldMode(memberWithoutEmail, 'admin')).toBe('admin')
  })

  test('disabled members can only clear an existing email', () => {
    expect(emailFieldMode({ ...member, disabled: true }, 'member')).toBe('clear-only')
    expect(emailFieldMode({ ...memberWithoutEmail, disabled: true }, 'member')).toBe('disabled')
  })
})

describe('buildEmailPatch', () => {
  test('omits an unchanged email, ignoring case and surrounding spaces', () => {
    expect(buildEmailPatch(member, 'member', ' Family@Example.com ')).toEqual({})
    expect(buildEmailPatch(memberWithoutEmail, 'member', '  ')).toEqual({})
  })

  test('sends a trimmed new email, or null to clear', () => {
    expect(buildEmailPatch(member, 'member', ' new@example.com ')).toEqual({ email: 'new@example.com' })
    expect(buildEmailPatch(memberWithoutEmail, 'member', 'new@example.com')).toEqual({ email: 'new@example.com' })
    expect(buildEmailPatch(member, 'member', ' ')).toEqual({ email: null })
  })

  test('never assigns an email to admins, on role changes or to disabled members', () => {
    expect(buildEmailPatch(admin, 'admin', 'new@example.com')).toEqual({})
    expect(buildEmailPatch(admin, 'member', 'new@example.com')).toEqual({})
    expect(buildEmailPatch(member, 'admin', 'new@example.com')).toEqual({})
    expect(buildEmailPatch({ ...member, disabled: true }, 'member', 'new@example.com')).toEqual({})
    expect(buildEmailPatch({ ...member, disabled: true }, 'member', '')).toEqual({ email: null })
  })
})

describe('isValidEmail', () => {
  test('rejects malformed and overlong addresses', () => {
    expect(isValidEmail(' family@example.com ')).toBe(true)
    expect(isValidEmail('family@localhost')).toBe(false)
    expect(isValidEmail('family')).toBe(false)
    expect(isValidEmail(`${'a'.repeat(250)}@example.com`)).toBe(false)
  })
})

describe('emailUpdateError', () => {
  test('localizes duplicate and ineligible responses only', () => {
    expect(emailUpdateError(409)?.message).toContain('別のユーザー')
    expect(emailUpdateError(400)?.message).toContain('有効なメンバー')
    expect(emailUpdateError(403)).toBeNull()
    expect(emailUpdateError(500)).toBeNull()
  })
})

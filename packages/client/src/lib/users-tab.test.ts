import { describe, expect, test } from 'bun:test'
import { defaultUsersTab, isUsersTab, resolveUsersTab } from '@/lib/users-tab'

describe('isUsersTab', () => {
  test('accepts only known tab values', () => {
    expect(isUsersTab('sessions')).toBe(true)
    expect(isUsersTab('bogus')).toBe(false)
    expect(isUsersTab('quick-connect')).toBe(false)
    expect(isUsersTab(undefined)).toBe(false)
    expect(isUsersTab(1)).toBe(false)
  })
})

describe('resolveUsersTab', () => {
  test('falls back to the role default for missing or invalid values', () => {
    expect(resolveUsersTab(undefined, true)).toBe('users')
    expect(resolveUsersTab(undefined, false)).toBe('sessions')
    expect(resolveUsersTab('bogus', true)).toBe(defaultUsersTab(true))
    expect(resolveUsersTab('quick-connect', false)).toBe('sessions')
    expect(resolveUsersTab('bogus', false)).toBe(defaultUsersTab(false))
  })

  test('members cannot open the admin-only users tab', () => {
    expect(resolveUsersTab('users', false)).toBe('sessions')
    expect(resolveUsersTab('users', true)).toBe('users')
  })

  test('keeps valid shared tabs for every role', () => {
    for (const isAdmin of [true, false]) {
      expect(resolveUsersTab('sessions', isAdmin)).toBe('sessions')
      expect(resolveUsersTab('account', isAdmin)).toBe('account')
    }
  })
})

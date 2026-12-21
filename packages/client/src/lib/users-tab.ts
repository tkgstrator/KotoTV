/** Tabs of the `/users` page and the role-aware `?tab=` resolution, kept pure for `bun:test`. */
export const USERS_TAB_VALUES = ['users', 'sessions', 'account'] as const
export type UsersTab = (typeof USERS_TAB_VALUES)[number]

export function isUsersTab(v: unknown): v is UsersTab {
  return typeof v === 'string' && (USERS_TAB_VALUES as readonly string[]).includes(v)
}

export function defaultUsersTab(isAdmin: boolean): UsersTab {
  return isAdmin ? 'users' : 'sessions'
}

/**
 * Active tab for a requested `?tab=` value. Unknown values and tabs the role
 * cannot see (members requesting `users`) fall back to the role default so the
 * page never renders without a matching panel.
 */
export function resolveUsersTab(requested: unknown, isAdmin: boolean): UsersTab {
  if (!isUsersTab(requested)) return defaultUsersTab(isAdmin)
  if (requested === 'users' && !isAdmin) return defaultUsersTab(isAdmin)
  return requested
}

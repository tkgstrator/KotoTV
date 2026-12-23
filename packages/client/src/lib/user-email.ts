/** Rules for the admin-managed sign-in email (Cloudflare email OTP), kept pure for `bun:test`. */

interface EmailOwner {
  role: 'admin' | 'member'
  disabled: boolean
  email: string | null
}

export type EmailFieldMode =
  | 'editable'
  | 'clear-only'
  | 'cleared-by-promotion'
  | 'admin'
  | 'admin-demotion'
  | 'disabled'

/** What the edit form may do with the email, given the role currently selected in the form. */
export function emailFieldMode(user: EmailOwner, nextRole: EmailOwner['role']): EmailFieldMode {
  if (nextRole === 'admin') return user.role === 'member' && user.email ? 'cleared-by-promotion' : 'admin'
  // The account must already be a member: demotion is saved first, then the email is assigned.
  if (user.role === 'admin') return 'admin-demotion'
  if (user.disabled) return user.email ? 'clear-only' : 'disabled'
  return 'editable'
}

/** PATCH fragment for the email: `{}` = unchanged, `null` = clear. Promotion is cleared by the server. */
export function buildEmailPatch(
  user: EmailOwner,
  nextRole: EmailOwner['role'],
  input: string
): { email?: string | null } {
  const mode = emailFieldMode(user, nextRole)
  if (mode !== 'editable' && mode !== 'clear-only') return {}
  const next = input.trim()
  if (next.length === 0) return user.email ? { email: null } : {}
  if (mode === 'clear-only' || next.toLowerCase() === user.email?.toLowerCase()) return {}
  return { email: next }
}

/** Catches typos before submitting; the server remains the authority on the exact format. */
export function isValidEmail(value: string): boolean {
  const email = value.trim()
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

/** An update rejected because of the email, shown next to the field instead of as a toast. */
export class UserEmailError extends Error {}

/**
 * Localized error for a rejected PATCH that contained an email. 400 is included because the form
 * validates every other field, leaving eligibility or address format as the cause.
 */
export function emailUpdateError(status: number): UserEmailError | null {
  if (status === 409) return new UserEmailError('このメールアドレスは別のユーザーに設定されています')
  if (status === 400 || status === 422) {
    return new UserEmailError(
      'メールアドレスを設定できません。形式と、対象が有効なメンバーであることを確認してください'
    )
  }
  return null
}

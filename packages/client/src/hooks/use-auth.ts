import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/api/client'
import { emailUpdateError } from '@/lib/user-email'

export interface AuthUser {
  id: string
  username: string
  displayName: string
  role: 'admin' | 'member'
  disabled: boolean
  createdAt: string
  updatedAt: string
}

/** Admin-only view from `/api/users`; the email is never part of the auth status user. */
export interface ManagedUser extends AuthUser {
  email: string | null
}

export interface AuthStatus {
  authEnabled: boolean
  needsSetup: boolean
  quickConnectEnabled: boolean
  authenticated: boolean
  user: AuthUser | null
}

export interface UserSession {
  id: string
  deviceName: string
  platform: string
  clientName: string
  lastUsedAt: string
  expiresAt: string
  createdAt: string
  isCurrent: boolean
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string } }
    if (body.error?.message) return body.error.message
  } catch {
    // ignore parse failure
  }
  return fallback
}

/**
 * Query prefixes whose data belongs to a specific signed-in account (or to the
 * admin role). They are *removed* — not just invalidated — on logout or account
 * switch so the next viewer never sees the previous account's cached data.
 */
export const USER_SCOPED_QUERY_KEYS = [
  ['users'],
  ['auth', 'sessions'],
  ['health'], // also covers ['health', 'logs', subsystem]
  ['recordings'],
  ['recording-tracks'],
  ['encode-jobs'],
  ['encode-settings']
] as const

export function clearUserScopedQueries(qc: QueryClient): void {
  for (const queryKey of USER_SCOPED_QUERY_KEYS) qc.removeQueries({ queryKey })
}

export function useAuthStatus() {
  return useQuery<AuthStatus>({
    queryKey: ['auth', 'status'],
    queryFn: async () => {
      const res = await api.api.auth.status.$get()
      if (!res.ok) throw new Error(await readErrorMessage(res, '認証状態の取得に失敗しました'))
      return (await res.json()) as AuthStatus
    },
    staleTime: 15_000,
    retry: false
  })
}

export function useCanManageServer(): boolean {
  const { data: status } = useAuthStatus()
  if (!status) return false
  if (!status.authEnabled) return !status.needsSetup
  return status.authenticated && status.user?.role === 'admin'
}

export function useSetupAdmin() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (input: { username: string; displayName: string; password: string; setupToken?: string }) => {
      const setupToken = input.setupToken?.trim()
      const res = await api.api.auth.setup.$post({
        json: {
          username: input.username,
          displayName: input.displayName,
          password: input.password,
          ...(setupToken ? { setupToken } : {}),
          deviceName: navigator.platform || 'Web Browser',
          platform: 'web',
          clientName: 'KotoTV Admin'
        }
      })
      if (!res.ok) throw new Error(await readErrorMessage(res, '管理者アカウントの作成に失敗しました'))
      return res.json()
    },
    onSuccess: () => {
      clearUserScopedQueries(qc)
      void qc.invalidateQueries()
    }
  })
}

export function useChangePassword() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (input: { currentPassword: string; newPassword: string }) => {
      const res = await api.api.auth.password.$post({ json: input })
      if (!res.ok) throw new Error(await readErrorMessage(res, 'パスワードの変更に失敗しました'))
      return res.json()
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['auth'] })
    }
  })
}

export function useLogin() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (input: { username: string; password: string }) => {
      const res = await api.api.auth.login.$post({
        json: {
          ...input,
          deviceName: navigator.platform || 'Web Browser',
          platform: 'web',
          clientName: 'KotoTV Admin'
        }
      })
      if (!res.ok) throw new Error(await readErrorMessage(res, 'ログインに失敗しました'))
      return res.json()
    },
    onSuccess: () => {
      clearUserScopedQueries(qc)
      void qc.invalidateQueries()
    }
  })
}

export function useLogout() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      const res = await api.api.auth.logout.$post()
      if (!res.ok) throw new Error(await readErrorMessage(res, 'サインアウトに失敗しました'))
    },
    onSuccess: () => {
      // Per-user / admin-only data must never be visible to whoever signs in next.
      clearUserScopedQueries(qc)
      void qc.invalidateQueries({ queryKey: ['auth'] })
    }
  })
}

export function useSessions(enabled: boolean, userId: string | undefined) {
  return useQuery<{ sessions: UserSession[] }>({
    // Scoped by account so a cached list can never be shown to a different user.
    queryKey: ['auth', 'sessions', userId ?? 'anon'],
    enabled,
    queryFn: async () => {
      const res = await api.api.auth.sessions.$get()
      if (!res.ok) throw new Error(await readErrorMessage(res, 'セッション一覧の取得に失敗しました'))
      return (await res.json()) as { sessions: UserSession[] }
    }
  })
}

export function useRevokeSession() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await api.api.auth.sessions[':id'].$delete({ param: { id } })
      if (!res.ok) throw new Error(await readErrorMessage(res, 'セッションの失効に失敗しました'))
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['auth', 'sessions'] })
      void qc.invalidateQueries({ queryKey: ['auth', 'status'] })
    }
  })
}

export function useAuthorizeQuickConnect() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (code: string) => {
      const res = await api.api.auth['quick-connect'].authorize.$post({ json: { code } })
      if (!res.ok) throw new Error(await readErrorMessage(res, 'Quick Connect の承認に失敗しました'))
      return (await res.json()) as { authorized: true; deviceName: string; platform: string; clientName: string }
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['auth', 'sessions'] })
    }
  })
}

export function useUsers(enabled: boolean) {
  return useQuery<{ users: ManagedUser[] }>({
    queryKey: ['users'],
    enabled,
    queryFn: async () => {
      const res = await api.api.users.$get()
      if (!res.ok) throw new Error(await readErrorMessage(res, 'ユーザー一覧の取得に失敗しました'))
      return (await res.json()) as { users: ManagedUser[] }
    }
  })
}

export function useCreateUser() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      username: string
      displayName: string
      password: string
      role: 'admin' | 'member'
    }) => {
      const res = await api.api.users.$post({ json: input })
      if (!res.ok) throw new Error(await readErrorMessage(res, 'ユーザーの作成に失敗しました'))
      return res.json()
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['users'] })
    }
  })
}

export function useUpdateUser() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      id: string
      displayName?: string
      password?: string
      role?: 'admin' | 'member'
      disabled?: boolean
      /** `null` clears the sign-in email; omit to leave it unchanged. */
      email?: string | null
    }) => {
      const { id, ...json } = input
      const res = await api.api.users[':id'].$patch({ param: { id }, json })
      if (!res.ok) {
        const emailError = json.email !== undefined ? emailUpdateError(res.status) : null
        if (emailError) throw emailError
        throw new Error(await readErrorMessage(res, 'ユーザーの更新に失敗しました'))
      }
      return res.json()
    },
    // Callers show the error themselves (inline or toast); skip the global toast so it appears once.
    onError: () => {},
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['users'] })
      // Self edits (display name) must reach the top bar / account panel immediately.
      void qc.invalidateQueries({ queryKey: ['auth', 'status'] })
    }
  })
}

export function useDeleteUser() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await api.api.users[':id'].$delete({ param: { id } })
      if (!res.ok) throw new Error(await readErrorMessage(res, 'ユーザーの削除に失敗しました'))
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['users'] })
    }
  })
}

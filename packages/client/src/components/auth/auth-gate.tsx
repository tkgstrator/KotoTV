import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { KotoTVIcon } from '@/components/shared/kototv-icon'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { USER_SCOPED_QUERY_KEYS, useAuthStatus, useLogin, useSetupAdmin } from '@/hooks/use-auth'

/**
 * Protects the web app for both initial admin setup (`needsSetup === true`) and
 * normal authentication (`authEnabled === true && !authenticated`).
 */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const { data: status, isLoading } = useAuthStatus()
  useResetOnAccountSwitch(status?.authenticated ? (status.user?.id ?? null) : null)

  if (isLoading) {
    return (
      <div className='flex min-h-screen items-center justify-center bg-background p-4'>
        <p className='text-sm text-muted-foreground'>KotoTV 管理コンソール — 認証状態を確認中...</p>
      </div>
    )
  }

  // The forms are separate components so they unmount once authenticated:
  // signing out always presents empty fields, never the previous credentials.
  if (status?.needsSetup) return <SetupForm />

  if (!status?.authEnabled || status.authenticated) {
    return <>{children}</>
  }

  return <LoginForm />
}

/**
 * When the signed-in account switches to a *different* account without a
 * logout (e.g. another tab signed in as someone else), reset every per-user
 * query so mounted screens refetch instead of showing the previous account's data.
 */
function useResetOnAccountSwitch(userId: string | null) {
  const qc = useQueryClient()
  const previous = useRef(userId)
  useEffect(() => {
    const prev = previous.current
    previous.current = userId
    if (prev && userId && prev !== userId) {
      for (const queryKey of USER_SCOPED_QUERY_KEYS) void qc.resetQueries({ queryKey })
    }
  }, [qc, userId])
}

function SetupForm() {
  const setupAdmin = useSetupAdmin()
  const [setupForm, setSetupForm] = useState({
    username: 'admin',
    displayName: '管理者',
    password: '',
    setupToken: ''
  })

  return (
    <div className='flex min-h-screen items-center justify-center bg-background px-6 py-12'>
      <div className='w-full max-w-[380px]'>
        <div className='mb-8 space-y-3'>
          <KotoTVIcon variant='tile' className='size-10' />
          <div className='space-y-1.5'>
            <h1 className='text-xl font-semibold tracking-tight text-foreground'>初期セットアップ</h1>
            <p className='text-sm text-muted-foreground'>
              最初の管理者アカウントを作成してください。作成後、すべての機能と Quick Connect が利用可能になります.
            </p>
          </div>
        </div>
        <form
          className='space-y-4'
          onSubmit={async (e) => {
            e.preventDefault()
            try {
              await setupAdmin.mutateAsync(setupForm)
              setSetupForm((f) => ({ ...f, password: '', setupToken: '' }))
              toast.success('管理者アカウントを作成しました')
            } catch (err) {
              toast.error(err instanceof Error ? err.message : 'セットアップに失敗しました')
            }
          }}
        >
          <div className='space-y-1.5'>
            <Label htmlFor='gate-setup-username'>ユーザー名</Label>
            <Input
              className='h-10'
              id='gate-setup-username'
              value={setupForm.username}
              onChange={(e) => setSetupForm((f) => ({ ...f, username: e.target.value }))}
              autoComplete='username'
              required
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='gate-setup-display'>表示名</Label>
            <Input
              className='h-10'
              id='gate-setup-display'
              value={setupForm.displayName}
              onChange={(e) => setSetupForm((f) => ({ ...f, displayName: e.target.value }))}
              required
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='gate-setup-password'>パスワード</Label>
            <Input
              className='h-10'
              id='gate-setup-password'
              type='password'
              value={setupForm.password}
              onChange={(e) => setSetupForm((f) => ({ ...f, password: e.target.value }))}
              autoComplete='new-password'
              minLength={8}
              required
            />
            <p className='text-xs text-muted-foreground'>8文字以上</p>
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='gate-setup-token'>セットアップトークン</Label>
            <Input
              className='h-10'
              id='gate-setup-token'
              type='password'
              placeholder='設定している場合のみ入力'
              value={setupForm.setupToken}
              onChange={(e) => setSetupForm((f) => ({ ...f, setupToken: e.target.value }))}
              autoComplete='off'
            />
          </div>
          <Button type='submit' disabled={setupAdmin.isPending} className='h-10 w-full'>
            {setupAdmin.isPending ? '作成中...' : '管理者を作成して開始'}
          </Button>
        </form>
      </div>
    </div>
  )
}

function LoginForm() {
  const login = useLogin()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  return (
    <div className='flex min-h-screen items-center justify-center bg-background px-6 py-12'>
      <div className='w-full max-w-[340px]'>
        <div className='mb-8 space-y-3'>
          <KotoTVIcon variant='tile' className='size-10' />
          <div className='space-y-1.5'>
            <h1 className='text-xl font-semibold tracking-tight text-foreground'>KotoTV 管理コンソール</h1>
            <p className='text-sm text-muted-foreground'>
              サーバーの管理にはサインインが必要です。視聴はネイティブアプリをご利用ください。
            </p>
          </div>
        </div>
        <form
          className='space-y-4'
          onSubmit={async (e) => {
            e.preventDefault()
            try {
              await login.mutateAsync({ username, password })
              setUsername('')
              setPassword('')
              toast.success('サインインしました')
            } catch (err) {
              toast.error(err instanceof Error ? err.message : 'サインインに失敗しました')
            }
          }}
        >
          <div className='space-y-1.5'>
            <Label htmlFor='gate-username'>ユーザー名</Label>
            <Input
              className='h-10'
              id='gate-username'
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete='username'
              required
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='gate-password'>パスワード</Label>
            <Input
              className='h-10'
              id='gate-password'
              type='password'
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete='current-password'
              required
            />
          </div>
          <Button type='submit' disabled={login.isPending} className='h-10 w-full'>
            {login.isPending ? '確認中...' : 'サインイン'}
          </Button>
        </form>
      </div>
    </div>
  )
}

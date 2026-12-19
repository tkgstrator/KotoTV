import { ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useAuthStatus, useLogin, useSetupAdmin } from '@/hooks/use-auth'

/**
 * Protects the web app for both initial admin setup (`needsSetup === true`) and
 * normal authentication (`authEnabled === true && !authenticated`).
 */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const { data: status, isLoading } = useAuthStatus()
  const setupAdmin = useSetupAdmin()
  const login = useLogin()

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [setupForm, setSetupForm] = useState({
    username: 'admin',
    displayName: '管理者',
    password: '',
    setupToken: ''
  })

  if (isLoading) {
    return (
      <div className='flex min-h-screen items-center justify-center bg-background p-4'>
        <p className='text-sm text-muted-foreground'>認証状態を確認中...</p>
      </div>
    )
  }

  if (status?.needsSetup) {
    return (
      <div className='flex min-h-screen items-center justify-center bg-background p-4'>
        <div className='w-full max-w-md rounded-lg border border-border bg-card p-6 shadow-sm'>
          <div className='mb-1 flex items-center gap-2'>
            <ShieldCheck className='size-5 text-primary' />
            <h1 className='text-lg font-bold text-foreground'>KotoTV 初期セットアップ</h1>
          </div>
          <p className='mb-5 text-xs text-muted-foreground'>
            最初の管理者アカウントを作成してください。作成後、すべての機能と Apple TV / モバイル向け Quick Connect
            が利用可能になります。
          </p>
          <form
            className='space-y-4'
            onSubmit={async (e) => {
              e.preventDefault()
              try {
                await setupAdmin.mutateAsync(setupForm)
                toast.success('管理者アカウントを作成しました')
              } catch (err) {
                toast.error(err instanceof Error ? err.message : 'セットアップに失敗しました')
              }
            }}
          >
            <div className='space-y-1.5'>
              <Label htmlFor='gate-setup-username'>ユーザー名</Label>
              <Input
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
                id='gate-setup-display'
                value={setupForm.displayName}
                onChange={(e) => setSetupForm((f) => ({ ...f, displayName: e.target.value }))}
                required
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='gate-setup-password'>パスワード（8文字以上）</Label>
              <Input
                id='gate-setup-password'
                type='password'
                value={setupForm.password}
                onChange={(e) => setSetupForm((f) => ({ ...f, password: e.target.value }))}
                autoComplete='new-password'
                minLength={8}
                required
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='gate-setup-token'>セットアップトークン（設定している場合のみ）</Label>
              <Input
                id='gate-setup-token'
                type='password'
                placeholder='未設定の場合は空欄のままでOK'
                value={setupForm.setupToken}
                onChange={(e) => setSetupForm((f) => ({ ...f, setupToken: e.target.value }))}
                autoComplete='off'
              />
            </div>
            <Button type='submit' disabled={setupAdmin.isPending} className='w-full'>
              {setupAdmin.isPending ? '作成中...' : '管理者を作成して開始'}
            </Button>
          </form>
        </div>
      </div>
    )
  }

  if (!status?.authEnabled || status.authenticated) {
    return <>{children}</>
  }

  return (
    <div className='flex min-h-screen items-center justify-center bg-background p-4'>
      <div className='w-full max-w-sm rounded-lg border border-border bg-card p-6 shadow-sm'>
        <h1 className='mb-1 text-lg font-bold text-foreground'>KotoTV にサインイン</h1>
        <p className='mb-5 text-xs text-muted-foreground'>このサーバーでは認証が有効になっています。</p>
        <form
          className='space-y-4'
          onSubmit={async (e) => {
            e.preventDefault()
            try {
              await login.mutateAsync({ username, password })
              toast.success('サインインしました')
            } catch (err) {
              toast.error(err instanceof Error ? err.message : 'サインインに失敗しました')
            }
          }}
        >
          <div className='space-y-1.5'>
            <Label htmlFor='gate-username'>ユーザー名</Label>
            <Input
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
              id='gate-password'
              type='password'
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete='current-password'
              required
            />
          </div>
          <Button type='submit' disabled={login.isPending} className='w-full'>
            {login.isPending ? '確認中...' : 'サインイン'}
          </Button>
        </form>
      </div>
    </div>
  )
}

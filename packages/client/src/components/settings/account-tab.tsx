import { format } from 'date-fns'
import { ja } from 'date-fns/locale'
import { KeyRound, Laptop, Lock, LogOut, Pencil, ShieldCheck, Smartphone, Trash2, Tv, UserPlus } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { StatusChip } from '@/components/shared/status-chip'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  type AuthUser,
  useAuthorizeQuickConnect,
  useAuthStatus,
  useChangePassword,
  useCreateUser,
  useDeleteUser,
  useLogin,
  useLogout,
  useRevokeSession,
  useSessions,
  useSetupAdmin,
  useUpdateUser,
  useUsers
} from '@/hooks/use-auth'

function PlatformIcon({ platform }: { platform: string }) {
  const lower = platform.toLowerCase()
  if (lower.includes('tvos') || lower.includes('tv')) return <Tv className='size-4 text-muted-foreground' />
  if (lower.includes('ios') || lower.includes('ipad')) return <Smartphone className='size-4 text-muted-foreground' />
  return <Laptop className='size-4 text-muted-foreground' />
}

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <div className='flex items-center gap-3 pb-[7px] pt-[18px]'>
      <span className='shrink-0 font-sans text-footnote font-bold uppercase tracking-[0.12em] text-muted-foreground'>
        {children}
      </span>
      <div className='h-px flex-1 bg-border' />
    </div>
  )
}

function EditUserDialog({ user, onClose }: { user: AuthUser; onClose: () => void }) {
  const updateUser = useUpdateUser()
  const [displayName, setDisplayName] = useState(user.displayName)
  const [role, setRole] = useState<'admin' | 'member'>(user.role)
  const [password, setPassword] = useState('')

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    try {
      await updateUser.mutateAsync({
        id: user.id,
        displayName: displayName.trim(),
        role,
        ...(password.length > 0 ? { password } : {})
      })
      toast.success(`「${displayName.trim()}」を更新しました`)
      onClose()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'ユーザーの更新に失敗しました')
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>ユーザーを編集 (@{user.username})</DialogTitle>
        </DialogHeader>
        <form className='space-y-4' onSubmit={handleSave}>
          <div className='space-y-1.5'>
            <Label htmlFor='edit-user-display'>表示名</Label>
            <Input
              id='edit-user-display'
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='edit-user-role'>権限</Label>
            <Select value={role} onValueChange={(v) => setRole(v as 'admin' | 'member')}>
              <SelectTrigger id='edit-user-role'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='member'>一般メンバー</SelectItem>
                <SelectItem value='admin'>管理者</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='edit-user-password'>新しいパスワード（変更する場合のみ・8文字以上）</Label>
            <Input
              id='edit-user-password'
              type='password'
              placeholder='空欄のままにすると変更しません'
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={password.length > 0 ? 8 : undefined}
              autoComplete='new-password'
            />
            <p className='text-caption2 text-muted-foreground'>
              権限変更またはパスワードリセットを行うと、対象ユーザーの全デバイスセッションが即時失効します。
            </p>
          </div>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={onClose}>
              キャンセル
            </Button>
            <Button type='submit' disabled={updateUser.isPending || displayName.trim().length === 0}>
              {updateUser.isPending ? '保存中...' : '保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function AccountTab() {
  const { data: status, isLoading } = useAuthStatus()
  const setupAdmin = useSetupAdmin()
  const login = useLogin()
  const logout = useLogout()
  const changePassword = useChangePassword()
  const authorizeQC = useAuthorizeQuickConnect()
  const revokeSession = useRevokeSession()

  const isAuthenticated = status?.authenticated === true
  const isAdmin = status?.user?.role === 'admin'
  const { data: sessionsData } = useSessions(isAuthenticated)
  const { data: usersData } = useUsers(isAuthenticated && isAdmin)

  const createUser = useCreateUser()
  const updateUser = useUpdateUser()
  const deleteUser = useDeleteUser()

  const [setupForm, setSetupForm] = useState({ username: 'admin', displayName: '管理者', password: '', setupToken: '' })
  const [loginForm, setLoginForm] = useState({ username: '', password: '' })
  const [pwForm, setPwForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' })
  const [qcCode, setQcCode] = useState('')
  const [editingUser, setEditingUser] = useState<AuthUser | null>(null)
  const [newUserForm, setNewUserForm] = useState({
    username: '',
    displayName: '',
    password: '',
    role: 'member' as 'admin' | 'member'
  })

  if (isLoading) {
    return <div className='p-6 text-sm text-muted-foreground'>認証状態を確認中...</div>
  }

  if (status?.needsSetup) {
    return (
      <div className='mx-auto max-w-xl px-4 pb-10'>
        <SectionHeading>初期管理者セットアップ</SectionHeading>
        <div className='rounded-[6px] border border-border bg-card p-5'>
          <p className='mb-4 text-sm text-muted-foreground'>
            管理者アカウントを作成すると、認証保護および Apple TV / iOS / iPadOS / macOS アプリ向けの Quick Connect
            が有効になります。
          </p>
          <form
            className='space-y-4'
            onSubmit={async (e) => {
              e.preventDefault()
              try {
                await setupAdmin.mutateAsync(setupForm)
                toast.success('管理者アカウントを作成しました')
              } catch (err) {
                toast.error(err instanceof Error ? err.message : '作成に失敗しました')
              }
            }}
          >
            <div className='space-y-1.5'>
              <Label htmlFor='setup-username'>ユーザー名</Label>
              <Input
                id='setup-username'
                value={setupForm.username}
                onChange={(e) => setSetupForm((f) => ({ ...f, username: e.target.value }))}
                required
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='setup-display'>表示名</Label>
              <Input
                id='setup-display'
                value={setupForm.displayName}
                onChange={(e) => setSetupForm((f) => ({ ...f, displayName: e.target.value }))}
                required
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='setup-password'>パスワード（8文字以上）</Label>
              <Input
                id='setup-password'
                type='password'
                value={setupForm.password}
                onChange={(e) => setSetupForm((f) => ({ ...f, password: e.target.value }))}
                minLength={8}
                required
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='setup-token'>セットアップトークン（設定している場合のみ）</Label>
              <Input
                id='setup-token'
                type='password'
                placeholder='未設定の場合は空欄のままでOK'
                value={setupForm.setupToken}
                onChange={(e) => setSetupForm((f) => ({ ...f, setupToken: e.target.value }))}
              />
            </div>
            <Button type='submit' disabled={setupAdmin.isPending} className='w-full'>
              <ShieldCheck className='mr-2 size-4' />
              {setupAdmin.isPending ? '作成中...' : '管理者を作成して認証を有効化'}
            </Button>
          </form>
        </div>
      </div>
    )
  }

  if (!isAuthenticated) {
    return (
      <div className='mx-auto max-w-xl px-4 pb-10'>
        <SectionHeading>サインイン</SectionHeading>
        <div className='rounded-[6px] border border-border bg-card p-5'>
          <form
            className='space-y-4'
            onSubmit={async (e) => {
              e.preventDefault()
              try {
                await login.mutateAsync(loginForm)
                toast.success('サインインしました')
              } catch (err) {
                toast.error(err instanceof Error ? err.message : 'サインインに失敗しました')
              }
            }}
          >
            <div className='space-y-1.5'>
              <Label htmlFor='login-username'>ユーザー名</Label>
              <Input
                id='login-username'
                value={loginForm.username}
                onChange={(e) => setLoginForm((f) => ({ ...f, username: e.target.value }))}
                required
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='login-password'>パスワード</Label>
              <Input
                id='login-password'
                type='password'
                value={loginForm.password}
                onChange={(e) => setLoginForm((f) => ({ ...f, password: e.target.value }))}
                required
              />
            </div>
            <Button type='submit' disabled={login.isPending} className='w-full'>
              {login.isPending ? '認証中...' : 'サインイン'}
            </Button>
          </form>
        </div>
      </div>
    )
  }

  return (
    <div className='mx-auto max-w-2xl px-4 pb-12'>
      <SectionHeading>ログイン中のアカウント</SectionHeading>
      <div className='flex items-center justify-between gap-4 rounded-[6px] border border-border bg-card p-4'>
        <div>
          <div className='flex items-center gap-2'>
            <p className='text-sm font-semibold text-foreground'>{status.user?.displayName}</p>
            <StatusChip variant={isAdmin ? 'info' : 'muted'} size='sm'>
              {status.user?.role.toUpperCase()}
            </StatusChip>
          </div>
          <p className='font-mono text-xs text-muted-foreground'>@{status.user?.username}</p>
        </div>
        <Button
          variant='outline'
          size='sm'
          disabled={logout.isPending}
          onClick={async () => {
            await logout.mutateAsync()
            toast.success('サインアウトしました')
          }}
        >
          <LogOut className='mr-1.5 size-3.5' />
          サインアウト
        </Button>
      </div>

      <SectionHeading>パスワード変更</SectionHeading>
      <div className='rounded-[6px] border border-border bg-card p-4'>
        <form
          className='grid grid-cols-1 gap-3 sm:grid-cols-3'
          onSubmit={async (e) => {
            e.preventDefault()
            if (pwForm.newPassword !== pwForm.confirmPassword) {
              toast.error('新しいパスワードが一致しません')
              return
            }
            try {
              await changePassword.mutateAsync({
                currentPassword: pwForm.currentPassword,
                newPassword: pwForm.newPassword
              })
              setPwForm({ currentPassword: '', newPassword: '', confirmPassword: '' })
              toast.success('パスワードを変更しました（他のデバイスは自動サインアウトされました）')
            } catch (err) {
              toast.error(err instanceof Error ? err.message : 'パスワード変更に失敗しました')
            }
          }}
        >
          <Input
            type='password'
            placeholder='現在のパスワード'
            value={pwForm.currentPassword}
            onChange={(e) => setPwForm((f) => ({ ...f, currentPassword: e.target.value }))}
            autoComplete='current-password'
            required
          />
          <Input
            type='password'
            placeholder='新しいパスワード (8文字以上)'
            value={pwForm.newPassword}
            onChange={(e) => setPwForm((f) => ({ ...f, newPassword: e.target.value }))}
            autoComplete='new-password'
            minLength={8}
            required
          />
          <Input
            type='password'
            placeholder='新しいパスワード (確認)'
            value={pwForm.confirmPassword}
            onChange={(e) => setPwForm((f) => ({ ...f, confirmPassword: e.target.value }))}
            autoComplete='new-password'
            minLength={8}
            required
          />
          <div className='flex items-center justify-between gap-3 sm:col-span-3'>
            <p className='text-caption2 text-muted-foreground'>
              変更するとこの端末以外のセッションはすべて失効します。
            </p>
            <Button type='submit' size='sm' disabled={changePassword.isPending} className='shrink-0'>
              <Lock className='mr-1.5 size-3.5' />
              {changePassword.isPending ? '変更中...' : 'パスワードを更新'}
            </Button>
          </div>
        </form>
      </div>

      <SectionHeading>Quick Connect（Apple TV / モバイル連携）</SectionHeading>
      <div className='rounded-[6px] border border-border bg-card p-4'>
        <p className='mb-3 text-xs text-muted-foreground'>
          Apple TV や iPhone / iPad / Mac の KotoTV アプリに表示された 6
          桁コードを入力すると、パスワード入力なしでサインインを承認できます。
        </p>
        <form
          className='flex flex-col gap-2 sm:flex-row'
          onSubmit={async (e) => {
            e.preventDefault()
            try {
              const res = await authorizeQC.mutateAsync(qcCode)
              setQcCode('')
              toast.success(`${res.deviceName} (${res.platform}) のサインインを承認しました`)
            } catch (err) {
              toast.error(err instanceof Error ? err.message : '承認に失敗しました')
            }
          }}
        >
          <Input
            placeholder='6桁コード（例: 482 910）'
            value={qcCode}
            onChange={(e) => setQcCode(e.target.value)}
            className='font-mono text-base tracking-[0.25em]'
            maxLength={9}
            required
          />
          <Button type='submit' disabled={authorizeQC.isPending} className='shrink-0'>
            <KeyRound className='mr-1.5 size-4' />
            {authorizeQC.isPending ? '承認中...' : 'コードを承認'}
          </Button>
        </form>
      </div>

      <SectionHeading>接続中のデバイス</SectionHeading>
      <div className='space-y-2'>
        {(sessionsData?.sessions ?? []).map((s) => (
          <div
            key={s.id}
            className='flex items-center justify-between gap-3 rounded-[6px] border border-border bg-card px-4 py-3'
          >
            <div className='flex items-center gap-3'>
              <PlatformIcon platform={s.platform} />
              <div>
                <div className='flex items-center gap-2'>
                  <span className='text-sm font-medium text-foreground'>{s.deviceName}</span>
                  {s.isCurrent && (
                    <StatusChip variant='ok' size='sm'>
                      THIS DEVICE
                    </StatusChip>
                  )}
                </div>
                <p className='font-mono text-xs text-muted-foreground'>
                  {s.clientName} · {s.platform} · 最終利用 {format(new Date(s.lastUsedAt), 'M/d HH:mm', { locale: ja })}
                </p>
              </div>
            </div>
            {!s.isCurrent && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant='ghost' size='sm' aria-label={`${s.deviceName} のセッションを失効`}>
                    <Trash2 className='size-4 text-destructive' />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>デバイスセッションを失効しますか？</AlertDialogTitle>
                    <AlertDialogDescription>
                      「{s.deviceName} ({s.platform})」から即時サインアウトされ、視聴中のストリームも停止します。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>キャンセル</AlertDialogCancel>
                    <AlertDialogAction
                      variant='destructive'
                      onClick={async () => {
                        try {
                          await revokeSession.mutateAsync(s.id)
                          toast.success('デバイスセッションを失効しました')
                        } catch (err) {
                          toast.error(err instanceof Error ? err.message : '失効に失敗しました')
                        }
                      }}
                    >
                      失効する
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </div>
        ))}
      </div>

      {isAdmin && (
        <>
          <SectionHeading>ユーザー管理（管理者）</SectionHeading>
          <div className='space-y-3'>
            <div className='space-y-2'>
              {(usersData?.users ?? []).map((u) => (
                <div
                  key={u.id}
                  className='flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-border bg-card px-4 py-3'
                >
                  <div>
                    <div className='flex items-center gap-2'>
                      <span className='text-sm font-semibold text-foreground'>{u.displayName}</span>
                      <StatusChip variant={u.role === 'admin' ? 'info' : 'muted'} size='sm'>
                        {u.role.toUpperCase()}
                      </StatusChip>
                      {u.disabled && (
                        <StatusChip variant='warn' size='sm'>
                          DISABLED
                        </StatusChip>
                      )}
                    </div>
                    <p className='font-mono text-xs text-muted-foreground'>@{u.username}</p>
                  </div>

                  <div className='flex items-center gap-2'>
                    <Button
                      variant='ghost'
                      size='sm'
                      aria-label={`${u.displayName} を編集`}
                      onClick={() => setEditingUser(u)}
                    >
                      <Pencil className='size-4 text-muted-foreground' />
                    </Button>
                    {u.id !== status.user?.id && (
                      <>
                        <Button
                          variant='outline'
                          size='sm'
                          onClick={async () => {
                            try {
                              await updateUser.mutateAsync({ id: u.id, disabled: !u.disabled })
                              toast.success(u.disabled ? 'ユーザーを有効化しました' : 'ユーザーを無効化しました')
                            } catch (err) {
                              toast.error(err instanceof Error ? err.message : '更新に失敗しました')
                            }
                          }}
                        >
                          {u.disabled ? '有効化' : '無効化'}
                        </Button>
                        <AlertDialog>
                          <AlertDialogTrigger asChild>
                            <Button variant='ghost' size='sm' aria-label={`${u.displayName} を削除`}>
                              <Trash2 className='size-4 text-destructive' />
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>ユーザーを削除しますか？</AlertDialogTitle>
                              <AlertDialogDescription>
                                「{u.displayName} (@{u.username}
                                )」とすべての接続セッションを削除します。この操作は取り消せません。
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>キャンセル</AlertDialogCancel>
                              <AlertDialogAction
                                variant='destructive'
                                onClick={async () => {
                                  try {
                                    await deleteUser.mutateAsync(u.id)
                                    toast.success('ユーザーを削除しました')
                                  } catch (err) {
                                    toast.error(err instanceof Error ? err.message : '削除に失敗しました')
                                  }
                                }}
                              >
                                削除する
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className='rounded-[6px] border border-border bg-card p-4'>
              <p className='mb-3 flex items-center gap-1.5 text-xs font-semibold text-foreground'>
                <UserPlus className='size-4' />
                新しいユーザーを追加
              </p>
              <form
                className='grid grid-cols-1 gap-3 sm:grid-cols-2'
                onSubmit={async (e) => {
                  e.preventDefault()
                  try {
                    await createUser.mutateAsync(newUserForm)
                    setNewUserForm({ username: '', displayName: '', password: '', role: 'member' })
                    toast.success('ユーザーを追加しました')
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : '追加に失敗しました')
                  }
                }}
              >
                <Input
                  placeholder='ユーザー名 (例: family)'
                  value={newUserForm.username}
                  onChange={(e) => setNewUserForm((f) => ({ ...f, username: e.target.value }))}
                  required
                />
                <Input
                  placeholder='表示名 (例: 家族)'
                  value={newUserForm.displayName}
                  onChange={(e) => setNewUserForm((f) => ({ ...f, displayName: e.target.value }))}
                  required
                />
                <Input
                  type='password'
                  placeholder='パスワード（8文字以上）'
                  value={newUserForm.password}
                  onChange={(e) => setNewUserForm((f) => ({ ...f, password: e.target.value }))}
                  minLength={8}
                  required
                />
                <Select
                  value={newUserForm.role}
                  onValueChange={(v) => setNewUserForm((f) => ({ ...f, role: v as 'admin' | 'member' }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='member'>一般メンバー</SelectItem>
                    <SelectItem value='admin'>管理者</SelectItem>
                  </SelectContent>
                </Select>
                <div className='sm:col-span-2'>
                  <Button type='submit' disabled={createUser.isPending} size='sm'>
                    {createUser.isPending ? '追加中...' : 'ユーザーを作成'}
                  </Button>
                </div>
              </form>
            </div>
          </div>
        </>
      )}

      {editingUser && <EditUserDialog user={editingUser} onClose={() => setEditingUser(null)} />}
    </div>
  )
}

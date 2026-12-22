import { format } from 'date-fns'
import { ja } from 'date-fns/locale'
import { Pencil, Trash2, UserCheck, UserX } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { UserEmailField } from '@/components/users/user-email-field'
import { errMsg, Field, type Role, RoleSelect } from '@/components/users/user-form-fields'
import { type ManagedUser, useDeleteUser, useUpdateUser } from '@/hooks/use-auth'
import { buildEmailPatch, isValidEmail, UserEmailError } from '@/lib/user-email'

// ─── Edit / password reset ───────────────────────────────────────────────────

function EditUserDialog({ user, isSelf, onClose }: { user: ManagedUser; isSelf: boolean; onClose: () => void }) {
  const updateUser = useUpdateUser()
  const [displayName, setDisplayName] = useState(user.displayName)
  const [role, setRole] = useState<Role>(user.role)
  const [password, setPassword] = useState('')
  const [email, setEmail] = useState(user.email ?? '')
  const [emailError, setEmailError] = useState<string | null>(null)
  const emailPatch = isSelf ? {} : buildEmailPatch(user, role, email)
  const revokes = !isSelf && (role !== user.role || password.length > 0 || emailPatch.email !== undefined)

  function changeRole(next: Role) {
    setRole(next)
    setEmailError(null)
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    setEmailError(null)
    if (emailPatch.email && !isValidEmail(emailPatch.email)) {
      setEmailError('メールアドレスの形式が正しくありません')
      return
    }
    try {
      await updateUser.mutateAsync({
        id: user.id,
        displayName: displayName.trim(),
        ...(!isSelf && role !== user.role ? { role } : {}),
        ...(!isSelf && password.length > 0 ? { password } : {}),
        ...emailPatch
      })
      toast.success(`「${displayName.trim()}」を更新しました${revokes ? '（セッションを失効しました）' : ''}`)
      onClose()
    } catch (err) {
      if (err instanceof UserEmailError) setEmailError(err.message)
      else toast.error(errMsg(err, 'ユーザーの更新に失敗しました'))
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className='max-h-[90dvh] overflow-y-auto sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>ユーザーを編集</DialogTitle>
          <DialogDescription className='font-mono'>@{user.username}</DialogDescription>
        </DialogHeader>
        <form className='space-y-4' onSubmit={handleSave}>
          <Field id='edit-user-display' label='表示名'>
            <Input
              id='edit-user-display'
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              maxLength={80}
              required
            />
          </Field>
          <Field id='edit-user-role' label='権限' hint={isSelf ? '自分自身の権限は変更できません' : undefined}>
            {isSelf ? (
              <Input id='edit-user-role' value='管理者' disabled />
            ) : (
              <RoleSelect id='edit-user-role' value={role} onChange={changeRole} />
            )}
          </Field>
          {isSelf ? (
            // Resetting your own password here would revoke this browser's session
            // while it still looked signed in; the account tab handles it safely.
            <p className='text-footnote text-muted-foreground'>
              自分のパスワードは「マイアカウント」タブから変更してください。管理者はメールでサインインできません。
            </p>
          ) : (
            <>
              <UserEmailField
                user={user}
                role={role}
                value={email}
                error={emailError}
                onChange={(value) => {
                  setEmail(value)
                  setEmailError(null)
                }}
              />
              <Field id='edit-user-password' label='パスワードをリセット（任意・8文字以上）'>
                <Input
                  id='edit-user-password'
                  type='password'
                  placeholder='空欄のままにすると変更しません'
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  minLength={password.length > 0 ? 8 : undefined}
                  maxLength={128}
                  autoComplete='new-password'
                />
              </Field>
              <p className='rounded-md bg-muted/60 px-3 py-2 text-footnote text-muted-foreground'>
                権限・メールアドレスの変更や解除、パスワードのリセットを行うと、このユーザーの全デバイス（Apple TV /
                iPhone / Web など）のセッションが即時失効し、再サインインが必要になります。
              </p>
            </>
          )}
          <DialogFooter>
            <Button type='button' variant='outline' onClick={onClose}>
              キャンセル
            </Button>
            <Button type='submit' disabled={updateUser.isPending || displayName.trim().length === 0}>
              {updateUser.isPending ? '保存中...' : revokes ? '保存してセッションを失効' : '保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ─── Row & list ──────────────────────────────────────────────────────────────

function UserRow({ user, isSelf, onEdit }: { user: ManagedUser; isSelf: boolean; onEdit: () => void }) {
  const updateUser = useUpdateUser()
  const deleteUser = useDeleteUser()

  async function toggleDisabled() {
    try {
      await updateUser.mutateAsync({ id: user.id, disabled: !user.disabled })
      toast.success(
        user.disabled ? `「${user.displayName}」を有効化しました` : `「${user.displayName}」を無効化しました`
      )
    } catch (err) {
      toast.error(errMsg(err, '更新に失敗しました'))
    }
  }

  const roleBadge = (
    <Badge variant={user.role === 'admin' ? 'default' : 'secondary'}>
      {user.role === 'admin' ? '管理者' : 'メンバー'}
    </Badge>
  )
  const statusBadge = (
    <Badge variant={user.disabled ? 'warning' : 'success'}>
      <span aria-hidden='true' className='size-1.5 rounded-full bg-current' />
      {user.disabled ? '無効' : '有効'}
    </Badge>
  )

  return (
    <TableRow>
      <TableCell className='px-4 py-3 align-middle'>
        <div className='flex min-w-0 items-center gap-3'>
          <span
            aria-hidden='true'
            className='flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-footnote font-bold text-muted-foreground'
          >
            {(user.displayName.trim().charAt(0) || user.username.charAt(0)).toUpperCase()}
          </span>
          <div className='min-w-0'>
            <div className='flex min-w-0 items-center gap-1.5'>
              <span className='truncate text-subheadline font-semibold text-foreground'>{user.displayName}</span>
              {isSelf && <Badge variant='success'>YOU</Badge>}
            </div>
            <p className='truncate font-mono text-footnote text-muted-foreground'>@{user.username}</p>
            {/* Mobile: role + state under the name instead of separate columns. */}
            <div className='mt-1.5 flex items-center gap-1.5 md:hidden'>
              {roleBadge}
              {statusBadge}
            </div>
          </div>
        </div>
      </TableCell>
      <TableCell className='hidden px-4 py-3 align-middle md:table-cell'>
        <div className='flex items-center'>{roleBadge}</div>
      </TableCell>
      <TableCell className='hidden px-4 py-3 align-middle md:table-cell'>
        <div className='flex items-center'>{statusBadge}</div>
      </TableCell>
      <TableCell className='hidden px-4 py-3 align-middle text-sm text-muted-foreground tabular-nums md:table-cell'>
        {format(new Date(user.createdAt), 'yyyy/MM/dd', { locale: ja })}
      </TableCell>
      <TableCell className='px-4 py-3 align-middle'>
        <div className='flex items-center justify-end gap-1'>
          <Button
            variant='ghost'
            size='icon-sm'
            aria-label={`${user.displayName} を編集`}
            title={isSelf ? '編集' : '編集 / メールアドレス / パスワードリセット'}
            onClick={onEdit}
          >
            <Pencil className='size-4 text-muted-foreground' />
          </Button>
          {!isSelf && (
            <>
              <Button
                variant='ghost'
                size='icon-sm'
                disabled={updateUser.isPending}
                aria-label={user.disabled ? `${user.displayName} を有効化` : `${user.displayName} を無効化`}
                title={user.disabled ? '有効化' : '無効化（全セッション失効）'}
                onClick={() => void toggleDisabled()}
              >
                {user.disabled ? (
                  <UserCheck className='size-4 text-success' />
                ) : (
                  <UserX className='size-4 text-muted-foreground' />
                )}
              </Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant='ghost' size='icon-sm' aria-label={`${user.displayName} を削除`} title='削除'>
                    <Trash2 className='size-4 text-destructive' />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>ユーザーを削除しますか？</AlertDialogTitle>
                    <AlertDialogDescription>
                      「{user.displayName}（@{user.username}
                      ）」と接続中のすべてのセッションを削除します。この操作は取り消せません。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>キャンセル</AlertDialogCancel>
                    <AlertDialogAction
                      variant='destructive'
                      onClick={async () => {
                        try {
                          await deleteUser.mutateAsync(user.id)
                          toast.success('ユーザーを削除しました')
                        } catch (err) {
                          toast.error(errMsg(err, '削除に失敗しました'))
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
      </TableCell>
    </TableRow>
  )
}

interface UserManagementPanelProps {
  users: ManagedUser[]
  currentUserId: string | undefined
  isPending: boolean
  isError: boolean
}

export function UserManagementPanel({ users, currentUserId, isPending, isError }: UserManagementPanelProps) {
  const [editing, setEditing] = useState<ManagedUser | null>(null)

  return (
    <>
      <div className='overflow-hidden rounded-lg border border-border bg-card'>
        <Table>
          <TableHeader className='hidden md:table-header-group'>
            <TableRow className='hover:bg-transparent'>
              <TableHead className='h-10 px-4 align-middle'>ユーザー</TableHead>
              <TableHead className='h-10 w-28 px-4 align-middle'>権限</TableHead>
              <TableHead className='h-10 w-24 px-4 align-middle'>状態</TableHead>
              <TableHead className='h-10 w-32 px-4 align-middle'>作成日</TableHead>
              <TableHead className='h-10 w-[136px] px-4 text-right align-middle'>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isPending || isError || users.length === 0 ? (
              <TableRow className='hover:bg-transparent'>
                <TableCell
                  colSpan={5}
                  className={`px-4 py-10 text-center text-footnote ${isError ? 'text-destructive' : 'text-muted-foreground'}`}
                >
                  {isPending ? '読み込み中…' : isError ? 'ユーザー一覧を取得できません' : 'ユーザーがいません'}
                </TableCell>
              </TableRow>
            ) : (
              users.map((u) => (
                <UserRow key={u.id} user={u} isSelf={u.id === currentUserId} onEdit={() => setEditing(u)} />
              ))
            )}
          </TableBody>
        </Table>
      </div>
      {editing && (
        <EditUserDialog user={editing} isSelf={editing.id === currentUserId} onClose={() => setEditing(null)} />
      )}
    </>
  )
}

import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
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
import { errMsg, Field, type Role, RoleSelect } from '@/components/users/user-form-fields'
import { useCreateUser } from '@/hooks/use-auth'

const EMPTY_NEW_USER = { username: '', displayName: '', password: '', role: 'member' as Role }

export function CreateUserDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const createUser = useCreateUser()

  // Block Escape / outside-click / Cancel while a submission is in flight.
  const handleOpenChange = (next: boolean) => {
    if (!next && createUser.isPending) return
    onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>ユーザーを追加</DialogTitle>
          <DialogDescription>
            家族や他の端末向けのアカウントを作成します。サインイン用メールアドレスは追加後に編集画面で設定できます。
          </DialogDescription>
        </DialogHeader>
        {/* Mounted only while open, so every dismissal discards typed passwords / role. */}
        {open && <CreateUserForm createUser={createUser} onDone={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  )
}

function CreateUserForm({ createUser, onDone }: { createUser: ReturnType<typeof useCreateUser>; onDone: () => void }) {
  const [form, setForm] = useState(EMPTY_NEW_USER)
  // A completion arriving after this form instance unmounted must not close a re-opened dialog.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const displayName = form.displayName.trim()
    try {
      await createUser.mutateAsync({ ...form, username: form.username.trim(), displayName })
      toast.success(`「${displayName}」を追加しました`)
      if (mounted.current) onDone()
    } catch (err) {
      toast.error(errMsg(err, 'ユーザーの追加に失敗しました'))
    }
  }

  return (
    <form className='space-y-4' onSubmit={handleSubmit}>
      <Field id='new-user-username' label='ユーザー名' hint='サインインに使用します（英数字推奨）'>
        <Input
          id='new-user-username'
          value={form.username}
          onChange={(e) => setForm((f) => ({ ...f, username: e.target.value }))}
          placeholder='family'
          autoComplete='off'
          className='font-mono'
          required
        />
      </Field>
      <Field id='new-user-display' label='表示名'>
        <Input
          id='new-user-display'
          value={form.displayName}
          onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value }))}
          placeholder='家族'
          required
        />
      </Field>
      <Field id='new-user-password' label='初期パスワード（8文字以上）'>
        <Input
          id='new-user-password'
          type='password'
          value={form.password}
          onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
          autoComplete='new-password'
          minLength={8}
          required
        />
      </Field>
      <Field id='new-user-role' label='権限'>
        <RoleSelect id='new-user-role' value={form.role} onChange={(role) => setForm((f) => ({ ...f, role }))} />
      </Field>
      <DialogFooter>
        <Button type='button' variant='outline' disabled={createUser.isPending} onClick={onDone}>
          キャンセル
        </Button>
        <Button type='submit' disabled={createUser.isPending}>
          {createUser.isPending ? '追加中...' : 'ユーザーを追加'}
        </Button>
      </DialogFooter>
    </form>
  )
}

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Field, type Role } from '@/components/users/user-form-fields'
import type { ManagedUser } from '@/hooks/use-auth'
import { type EmailFieldMode, emailFieldMode } from '@/lib/user-email'

const HINTS: Record<EmailFieldMode, string> = {
  editable: 'このメールアドレス宛のワンタイムコードでサインインできます。有効なメンバーにのみ設定できます。',
  'clear-only': '無効化中のユーザーには設定できません（解除のみ可能です）。',
  'cleared-by-promotion': '管理者はメールでサインインできません。保存するとメールアドレスの設定は解除されます。',
  admin: '管理者はメールでサインインできません。有効なメンバーにのみ設定できます。',
  'admin-demotion': 'メンバーへの変更を保存した後に設定できます。',
  disabled: '無効化中のユーザーには設定できません。有効化してから設定してください。'
}

interface UserEmailFieldProps {
  user: ManagedUser
  role: Role
  value: string
  error: string | null
  onChange: (value: string) => void
}

export function UserEmailField({ user, role, value, error, onChange }: UserEmailFieldProps) {
  const mode = emailFieldMode(user, role)
  const current = user.email ?? ''
  const canClear = mode === 'editable' || mode === 'clear-only'
  const willClear = canClear && current.length > 0 && value.trim().length === 0

  return (
    <Field id='edit-user-email' label='サインイン用メールアドレス（任意）'>
      <div className='flex items-center gap-2'>
        <Input
          id='edit-user-email'
          type='email'
          // Outside the editable modes show what is stored, not a draft that will not be saved.
          value={canClear ? value : current}
          onChange={(e) => onChange(e.target.value)}
          placeholder={mode === 'editable' ? 'family@example.com' : '未設定'}
          autoComplete='off'
          maxLength={254}
          disabled={mode !== 'editable'}
          aria-invalid={error !== null}
          aria-describedby={error ? 'edit-user-email-error edit-user-email-hint' : 'edit-user-email-hint'}
        />
        {canClear && current.length > 0 && (
          <Button
            type='button'
            variant='outline'
            aria-label={willClear ? 'メールアドレスを元に戻す' : 'メールアドレスを解除'}
            onClick={() => onChange(willClear ? current : '')}
          >
            {willClear ? '元に戻す' : '解除'}
          </Button>
        )}
      </div>
      {error && (
        <p id='edit-user-email-error' role='alert' className='text-footnote text-destructive'>
          {error}
        </p>
      )}
      <p id='edit-user-email-hint' className='text-footnote text-muted-foreground'>
        {willClear ? '保存すると設定を解除し、メールでサインインできなくなります。' : HINTS[mode]}
      </p>
    </Field>
  )
}

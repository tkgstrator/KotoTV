import { format } from 'date-fns'
import { ja } from 'date-fns/locale'
import { Laptop, Lock, LogOut, Smartphone, Trash2, Tv } from 'lucide-react'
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
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { type AuthUser, type UserSession, useChangePassword, useLogout, useRevokeSession } from '@/hooks/use-auth'

const errMsg = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback)

/** Section header that sits directly on the canvas (no wrapping card). */
function PanelHeading({ title, description }: { title: string; description?: string }) {
  return (
    <div className='mb-3'>
      <h2 className='text-body font-semibold text-foreground'>{title}</h2>
      {description && <p className='mt-0.5 text-footnote text-muted-foreground'>{description}</p>}
    </div>
  )
}

// ─── Device sessions ─────────────────────────────────────────────────────────

function PlatformIcon({ platform }: { platform: string }) {
  const lower = platform.toLowerCase()
  const cls = 'size-[18px] text-muted-foreground'
  if (lower.includes('tv')) return <Tv className={cls} />
  if (lower.includes('ios') || lower.includes('ipad') || lower.includes('android'))
    return <Smartphone className={cls} />
  return <Laptop className={cls} />
}

function SessionRow({ session }: { session: UserSession }) {
  const revoke = useRevokeSession()
  return (
    <div className='flex items-center gap-3 border-b border-border/70 px-4 py-3 transition-colors last:border-b-0 hover:bg-muted/40'>
      <span className='flex size-9 shrink-0 items-center justify-center rounded-full bg-muted'>
        <PlatformIcon platform={session.platform} />
      </span>
      <div className='min-w-0 flex-1'>
        <div className='flex min-w-0 items-center gap-1.5'>
          <span className='truncate text-subheadline font-medium text-foreground'>{session.deviceName}</span>
          {session.isCurrent && (
            <StatusChip variant='ok' size='sm'>
              THIS DEVICE
            </StatusChip>
          )}
        </div>
        <p className='truncate text-footnote text-muted-foreground'>
          {session.clientName} · <span className='font-mono'>{session.platform}</span>
        </p>
      </div>
      <div className='hidden shrink-0 text-right text-footnote text-muted-foreground tabular-nums sm:block'>
        <div>最終利用 {format(new Date(session.lastUsedAt), 'M/d HH:mm', { locale: ja })}</div>
        <div>期限 {format(new Date(session.expiresAt), 'yyyy/M/d', { locale: ja })}</div>
      </div>
      {session.isCurrent ? (
        <span className='w-8 shrink-0' />
      ) : (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant='ghost' size='icon-sm' aria-label={`${session.deviceName} のセッションを失効`} title='失効'>
              <Trash2 className='size-4 text-destructive' />
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>デバイスセッションを失効しますか？</AlertDialogTitle>
              <AlertDialogDescription>
                「{session.deviceName}（{session.platform}）」は即時サインアウトされ、再生中のストリームも停止します。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>キャンセル</AlertDialogCancel>
              <AlertDialogAction
                variant='destructive'
                onClick={async () => {
                  try {
                    await revoke.mutateAsync(session.id)
                    toast.success('デバイスセッションを失効しました')
                  } catch (err) {
                    toast.error(errMsg(err, '失効に失敗しました'))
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
  )
}

interface DeviceSessionsPanelProps {
  sessions: UserSession[]
  isPending: boolean
  isError: boolean
}

export function DeviceSessionsPanel({ sessions, isPending, isError }: DeviceSessionsPanelProps) {
  return (
    <section>
      <PanelHeading
        title='接続デバイス'
        description='あなたのアカウントでサインイン中のデバイスです。心当たりのないデバイスは失効してください。'
      />
      <div className='overflow-hidden rounded-lg border border-border bg-card'>
        {isPending ? (
          <p className='px-4 py-10 text-center text-footnote text-muted-foreground'>読み込み中…</p>
        ) : isError ? (
          <p className='px-4 py-10 text-center text-footnote text-destructive'>セッション一覧を取得できません</p>
        ) : sessions.length === 0 ? (
          <p className='px-4 py-10 text-center text-footnote text-muted-foreground'>接続中のデバイスはありません</p>
        ) : (
          sessions.map((s) => <SessionRow key={s.id} session={s} />)
        )}
      </div>
    </section>
  )
}

// ─── My account ──────────────────────────────────────────────────────────────

const EMPTY_PW = { currentPassword: '', newPassword: '', confirmPassword: '' }

export function MyAccountPanel({ user }: { user: AuthUser }) {
  const logout = useLogout()
  const changePassword = useChangePassword()
  const [pw, setPw] = useState(EMPTY_PW)
  const mismatch = pw.confirmPassword.length > 0 && pw.newPassword !== pw.confirmPassword

  return (
    <div className='grid max-w-3xl gap-8'>
      <section>
        <PanelHeading title='プロフィール' />
        <div className='flex flex-wrap items-center gap-4 rounded-lg border border-border bg-card px-4 py-4'>
          <span
            aria-hidden='true'
            className='flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/12 text-body font-bold text-primary'
          >
            {(user.displayName.trim().charAt(0) || user.username.charAt(0)).toUpperCase()}
          </span>
          <div className='min-w-0 flex-1'>
            <div className='flex items-center gap-2'>
              <span className='truncate text-body font-semibold text-foreground'>{user.displayName}</span>
              <StatusChip variant={user.role === 'admin' ? 'info' : 'muted'} size='sm'>
                {user.role === 'admin' ? 'ADMIN' : 'MEMBER'}
              </StatusChip>
            </div>
            <p className='font-mono text-footnote text-muted-foreground'>@{user.username}</p>
            <p className='text-footnote text-muted-foreground tabular-nums'>
              作成日 {format(new Date(user.createdAt), 'yyyy/MM/dd', { locale: ja })}
            </p>
          </div>
          <Button
            variant='outline'
            size='sm'
            disabled={logout.isPending}
            onClick={async () => {
              try {
                await logout.mutateAsync()
                toast.success('サインアウトしました')
              } catch (err) {
                toast.error(errMsg(err, 'サインアウトに失敗しました'))
              }
            }}
          >
            <LogOut className='size-3.5' />
            サインアウト
          </Button>
        </div>
      </section>

      <section>
        <PanelHeading
          title='パスワード変更'
          description='変更すると、このブラウザ以外のすべてのデバイスが自動的にサインアウトされます。'
        />
        <form
          className='grid max-w-md gap-3'
          onSubmit={async (e) => {
            e.preventDefault()
            if (pw.newPassword !== pw.confirmPassword) {
              toast.error('新しいパスワードが一致しません')
              return
            }
            try {
              await changePassword.mutateAsync({ currentPassword: pw.currentPassword, newPassword: pw.newPassword })
              setPw(EMPTY_PW)
              toast.success('パスワードを変更しました（他のデバイスはサインアウトされました）')
            } catch (err) {
              toast.error(errMsg(err, 'パスワードの変更に失敗しました'))
            }
          }}
        >
          <div className='space-y-1.5'>
            <Label htmlFor='pw-current'>現在のパスワード</Label>
            <Input
              id='pw-current'
              type='password'
              value={pw.currentPassword}
              onChange={(e) => setPw((f) => ({ ...f, currentPassword: e.target.value }))}
              autoComplete='current-password'
              required
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='pw-new'>新しいパスワード（8文字以上）</Label>
            <Input
              id='pw-new'
              type='password'
              value={pw.newPassword}
              onChange={(e) => setPw((f) => ({ ...f, newPassword: e.target.value }))}
              autoComplete='new-password'
              minLength={8}
              required
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='pw-confirm'>新しいパスワード（確認）</Label>
            <Input
              id='pw-confirm'
              type='password'
              value={pw.confirmPassword}
              onChange={(e) => setPw((f) => ({ ...f, confirmPassword: e.target.value }))}
              autoComplete='new-password'
              minLength={8}
              aria-invalid={mismatch}
              required
            />
            {mismatch && <p className='text-footnote text-destructive'>パスワードが一致しません</p>}
          </div>
          <div>
            <Button type='submit' size='sm' disabled={changePassword.isPending || mismatch}>
              <Lock className='size-3.5' />
              {changePassword.isPending ? '変更中...' : 'パスワードを更新'}
            </Button>
          </div>
        </form>
      </section>
    </div>
  )
}

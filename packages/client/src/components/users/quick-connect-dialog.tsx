import { REGEXP_ONLY_DIGITS } from 'input-otp'
import { KeyRound } from 'lucide-react'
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
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from '@/components/ui/input-otp'
import { Label } from '@/components/ui/label'
import { useAuthorizeQuickConnect } from '@/hooks/use-auth'

/** Keeps digits only and caps at 6 so pasted "482 910" / "482-910" work. */
function normalizeCode(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6)
}

const errMsg = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback)

interface QuickConnectDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  enabled: boolean
}

export function QuickConnectDialog({ open, onOpenChange, enabled }: QuickConnectDialogProps) {
  const authorize = useAuthorizeQuickConnect()

  // Block Escape / outside-click / Cancel while an authorization is in flight.
  const handleOpenChange = (next: boolean) => {
    if (!next && authorize.isPending) return
    onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className='sm:max-w-md' showCloseButton={!authorize.isPending}>
        <DialogHeader>
          <DialogTitle>Quick Connect</DialogTitle>
          <DialogDescription>
            Apple TV や iPhone / iPad / Mac の KotoTV アプリに表示された 6 桁のコードを入力すると、
            パスワードを入力せずにそのデバイスのサインインを承認できます。
          </DialogDescription>
        </DialogHeader>
        {/* Mounted only while open, so every dismissal discards the typed code. */}
        {open && (
          <QuickConnectForm
            authorize={authorize}
            enabled={enabled}
            onCancel={() => handleOpenChange(false)}
            onDone={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

interface QuickConnectFormProps {
  authorize: ReturnType<typeof useAuthorizeQuickConnect>
  enabled: boolean
  onCancel: () => void
  onDone: () => void
}

function QuickConnectForm({ authorize, enabled, onCancel, onDone }: QuickConnectFormProps) {
  const [code, setCode] = useState('')
  // A completion arriving after this form unmounted must not close a re-opened dialog.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const ready = code.length === 6

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    try {
      const res = await authorize.mutateAsync(code)
      toast.success(`${res.deviceName}（${res.platform}）のサインインを承認しました`)
      if (mounted.current) onDone()
    } catch (err) {
      toast.error(errMsg(err, '承認に失敗しました'))
    }
  }

  return (
    <form className='space-y-4' onSubmit={handleSubmit}>
      {!enabled && (
        <p className='text-footnote text-amber-700 dark:text-amber-400'>
          このサーバーでは Quick Connect が無効になっています。
        </p>
      )}
      <div className='flex flex-col items-center gap-2'>
        <Label htmlFor='quick-connect-code' className='sr-only'>
          6 桁コード
        </Label>
        <InputOTP
          id='quick-connect-code'
          autoFocus
          maxLength={6}
          pattern={REGEXP_ONLY_DIGITS}
          inputMode='numeric'
          autoComplete='one-time-code'
          pasteTransformer={normalizeCode}
          value={code}
          onChange={(v) => setCode(normalizeCode(v))}
          disabled={!enabled || authorize.isPending}
        >
          <InputOTPGroup>
            {[0, 1, 2].map((i) => (
              <InputOTPSlot key={i} index={i} className='h-12 w-11 font-mono text-lg tabular-nums' />
            ))}
          </InputOTPGroup>
          <InputOTPSeparator />
          <InputOTPGroup>
            {[3, 4, 5].map((i) => (
              <InputOTPSlot key={i} index={i} className='h-12 w-11 font-mono text-lg tabular-nums' />
            ))}
          </InputOTPGroup>
        </InputOTP>
        <p className='text-footnote text-muted-foreground'>
          承認したデバイスはあなたのアカウントでサインインし、「接続デバイス」に表示されます。
        </p>
      </div>
      <DialogFooter>
        <Button type='button' variant='outline' onClick={onCancel} disabled={authorize.isPending}>
          キャンセル
        </Button>
        <Button type='submit' disabled={!enabled || !ready || authorize.isPending}>
          <KeyRound className='size-4' />
          {authorize.isPending ? '承認中...' : 'デバイスを承認'}
        </Button>
      </DialogFooter>
    </form>
  )
}

import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { AuthUser } from '@/hooks/use-auth'

export type Role = AuthUser['role']

export const errMsg = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback)

export function RoleSelect({ id, value, onChange }: { id: string; value: Role; onChange: (v: Role) => void }) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as Role)}>
      <SelectTrigger id={id} className='w-full'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value='member'>一般メンバー — 録画の閲覧・予約</SelectItem>
        <SelectItem value='admin'>管理者 — サーバー設定・ユーザー管理</SelectItem>
      </SelectContent>
    </Select>
  )
}

export function Field({
  id,
  label,
  hint,
  children
}: {
  id: string
  label: string
  hint?: string | undefined
  children: React.ReactNode
}) {
  return (
    <div className='space-y-1.5'>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className='text-footnote text-muted-foreground'>{hint}</p>}
    </div>
  )
}

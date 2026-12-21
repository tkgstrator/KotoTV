import type { ReactNode } from 'react'
import { Label } from '@/components/ui/label'

export const QUALITY_OPTIONS = [
  ['high', '高画質'],
  ['medium', '標準'],
  ['low', '省容量']
] as const

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className='flex flex-col gap-1.5'>
      <Label className='text-footnote font-semibold text-muted-foreground'>{label}</Label>
      {children}
    </div>
  )
}

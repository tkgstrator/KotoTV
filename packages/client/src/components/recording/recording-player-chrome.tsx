import { Link } from '@tanstack/react-router'
import { ChevronLeft } from 'lucide-react'
import type * as React from 'react'
import { StatusChip } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'

export const WELL_CLS = 'flex flex-1 items-center justify-center bg-[hsl(222_30%_5%)]'

export function PlayerHeader({ children }: { children?: React.ReactNode }) {
  return (
    <header className='flex h-11 shrink-0 items-center gap-2 border-b border-border bg-card px-3'>
      <Link to='/recordings' aria-label='録画一覧へ戻る'>
        <Button
          variant='ghost'
          size='sm'
          className='h-7 gap-1 px-2 font-mono text-[0.6875rem] font-bold text-muted-foreground hover:text-foreground'
        >
          <ChevronLeft className='size-4' />
          録画一覧
        </Button>
      </Link>
      {children}
    </header>
  )
}

export function ErrorCard({
  code,
  title,
  message,
  action
}: {
  code: string
  title: string
  message: string
  action: React.ReactNode
}) {
  return (
    <div className={`${WELL_CLS} p-6`}>
      <div role='alert' className='max-w-[480px] rounded-md border border-border bg-card p-4'>
        <div className='mb-2.5 flex items-center gap-2'>
          <StatusChip variant='fatal' size='sm'>
            {code}
          </StatusChip>
          <span className='text-[0.875rem] font-bold'>{title}</span>
        </div>
        <p className='mb-3 text-[0.75rem] text-muted-foreground'>{message}</p>
        {action}
      </div>
    </div>
  )
}

export function Spinner({ label, chip }: { label: string; chip?: string }) {
  return (
    <div className={`${WELL_CLS} flex-col gap-3`}>
      <div role='status' className='h-9 w-9 animate-spin rounded-full border-[2.5px] border-muted border-t-primary'>
        <span className='sr-only'>{label}</span>
      </div>
      {chip && (
        <StatusChip variant='info' size='sm'>
          {chip}
        </StatusChip>
      )}
    </div>
  )
}

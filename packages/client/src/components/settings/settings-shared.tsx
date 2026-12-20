import type * as React from 'react'

export type SubStatus = 'ok' | 'warn' | 'err'

export function fmtBytes(bytes: number): string {
  const GB = 1024 * 1024 * 1024
  const MB = 1024 * 1024
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`
  if (bytes >= MB) return `${(bytes / MB).toFixed(0)} MB`
  return `${bytes} B`
}

/**
 * Uppercase label + divider line that matches the ステータス page rhythm.
 * `action` lets a tab drop its primary control (segment, switch…) into the
 * heading row instead of burying it in a bigger settings Row below — keeps
 * every card in the settings page feeling like the Status cards: compact
 * detail table in the card, chrome lives outside it.
 */
export function SectHead({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className='flex items-center gap-3 pb-[7px] pt-[18px]'>
      <span className='shrink-0 font-sans text-footnote font-bold uppercase tracking-[0.12em] text-muted-foreground'>
        {children}
      </span>
      <div className='h-px flex-1 bg-border' />
      {action && <div className='shrink-0'>{action}</div>}
    </div>
  )
}

import type { Recording } from '@server/schemas/recording.dto'
import { format } from 'date-fns'
import { FileCog, Play } from 'lucide-react'
import type * as React from 'react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { userSeek } from '@/components/player/hls-player'
import { QualityNote } from '@/components/recording/recording-badges'
import { StatusChip } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { useClock } from '@/hooks/use-clock'
import { effectiveVideoDuration } from '@/hooks/use-recording-playback'
import { cn } from '@/lib/utils'

export const STUB_CHAPTERS = [
  { seconds: 0, title: 'オープニング' },
  { seconds: 300, title: '本編開始' },
  { seconds: 1800, title: '後半' },
  { seconds: 3000, title: 'エンディング' }
]

export function formatTimestamp(sec: number): string {
  const total = Math.max(0, Math.floor(sec))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  return `${m}:${String(s).padStart(2, '0')}`
}

/** "前回の続きから再生します" toast with a "最初から" escape hatch. */
export function showResumeToast(seconds: number, onRestart: () => void) {
  const id = toast(
    <div className='flex items-center gap-2.5 text-[0.8125rem]'>
      <Play className='size-3.5 shrink-0 fill-primary text-primary' />
      <span className='flex-1 font-sans'>前回の続きから再生します</span>
      <StatusChip variant='done' size='sm'>
        {formatTimestamp(seconds)}
      </StatusChip>
      <button
        type='button'
        className='font-mono text-[0.6875rem] font-bold text-muted-foreground transition-colors hover:text-foreground'
        onClick={() => {
          onRestart()
          toast.dismiss(id)
        }}
      >
        最初から
      </button>
    </div>,
    { duration: 8000 }
  )
}

interface IdentityStripProps {
  rec: Recording
  channelName?: string | undefined
  isChase: boolean
  onEncode?: (() => void) | undefined
}

export function InlineIdentityStrip({ rec, channelName, isChase, onEncode }: IdentityStripProps) {
  const dateLabel = rec.startedAt ? format(new Date(rec.startedAt), 'yyyy-MM-dd HH:mm') : '—'
  const durationLabel = rec.durationSec ? formatTimestamp(rec.durationSec) : null

  return (
    <div className='flex-shrink-0 border-t border-border bg-card'>
      <div className='flex items-center gap-2 border-b border-border/50 px-3 py-2'>
        <h1 className='flex-1 truncate font-sans text-[0.875rem] font-bold leading-snug'>{rec.title}</h1>
        {onEncode && rec.status === 'completed' && (
          <Button
            variant='ghost'
            size='sm'
            className='h-7 shrink-0 gap-1 px-2 text-[0.75rem] text-muted-foreground hover:text-foreground'
            onClick={onEncode}
          >
            <FileCog className='size-3.5' />
            エンコード
          </Button>
        )}
      </div>

      <div className='flex items-center gap-1.5 overflow-x-auto px-3 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'>
        {isChase ? (
          <StatusChip variant='rec' dot size='sm'>
            追っかけ再生
          </StatusChip>
        ) : (
          <StatusChip variant='done' size='sm'>
            VOD
          </StatusChip>
        )}
        <StatusChip variant='muted' size='sm'>
          {channelName ?? rec.channelId}
        </StatusChip>
        <StatusChip variant='muted' size='sm'>
          {dateLabel}
        </StatusChip>
        {durationLabel && (
          <StatusChip variant='muted' size='sm'>
            {durationLabel}
          </StatusChip>
        )}
        {rec.sizeBytes && (
          <StatusChip variant='muted' size='sm'>
            {(rec.sizeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB
          </StatusChip>
        )}
        {rec.encodedProfileId && (
          <StatusChip variant='muted' size='sm'>
            変換済
          </StatusChip>
        )}
        <QualityNote rec={rec} className='ml-1 font-mono text-[0.6875rem]' />
      </div>
    </div>
  )
}

export function ChapterPanel({ videoRef }: { videoRef: React.RefObject<HTMLVideoElement | null> }) {
  const [currentSeconds, setCurrentSeconds] = useState(0)

  useEffect(() => {
    const id = setInterval(() => {
      const v = videoRef.current
      if (v) setCurrentSeconds(Math.floor(v.currentTime))
    }, 500)
    return () => clearInterval(id)
  }, [videoRef])

  const activeIdx = STUB_CHAPTERS.reduce((acc, ch, idx) => (currentSeconds >= ch.seconds ? idx : acc), 0)

  const seekTo = (seconds: number) => {
    const v = videoRef.current
    if (!v) return
    const duration = effectiveVideoDuration(v.duration, v.seekable)
    userSeek(v, duration ? Math.min(seconds, duration) : seconds)
    v.play().catch(() => {})
  }

  return (
    <aside
      aria-label='チャプター'
      className={cn(
        'flex flex-col overflow-hidden bg-card',
        'w-full border-t border-border',
        'lg:w-[260px] lg:flex-shrink-0 lg:border-l lg:border-t-0'
      )}
    >
      <div className='flex flex-shrink-0 items-center justify-between border-b border-border px-3 py-2'>
        <span className='font-mono text-[0.6rem] font-bold uppercase tracking-[0.12em] text-muted-foreground'>
          チャプター
        </span>
        <StatusChip variant='muted' size='sm'>
          {STUB_CHAPTERS.length} 件 · 候補
        </StatusChip>
      </div>

      <ul className='flex-1 overflow-y-auto [scrollbar-width:thin] [&::-webkit-scrollbar-thumb]:rounded-sm [&::-webkit-scrollbar-thumb]:bg-border [&::-webkit-scrollbar]:w-1'>
        {STUB_CHAPTERS.map((ch, idx) => {
          const isActive = idx === activeIdx
          return (
            <li key={ch.seconds} className='border-b border-border/60'>
              <button
                type='button'
                aria-current={isActive ? 'true' : undefined}
                onClick={() => seekTo(ch.seconds)}
                className={cn(
                  'grid w-full cursor-pointer grid-cols-[54px_1fr_10px] items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/50',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                  isActive && 'bg-primary/10'
                )}
              >
                <span className='font-mono text-[0.625rem] tabular-nums text-muted-foreground'>
                  {formatTimestamp(ch.seconds)}
                </span>
                <span
                  className={cn(
                    'truncate font-sans text-[0.75rem] font-semibold',
                    isActive ? 'text-primary' : 'text-foreground'
                  )}
                >
                  {ch.title}
                </span>
                <Play
                  className={cn('size-2.5 shrink-0', isActive ? 'text-primary' : 'text-muted-foreground/40')}
                  fill={isActive ? 'currentColor' : 'none'}
                />
              </button>
            </li>
          )
        })}
      </ul>

      <div className='flex-shrink-0 border-t border-border px-3 py-2.5'>
        <p className='line-clamp-4 font-sans text-[0.75rem] leading-relaxed text-muted-foreground'>
          録画番組の詳細説明がここに表示されます。番組データは Phase 6 以降で Mirakc から取得予定です。
        </p>
      </div>
    </aside>
  )
}

function LogLine({ ts, level, children }: { ts: string; level: 'ok' | 'err' | 'info'; children: React.ReactNode }) {
  const levelClass = level === 'ok' ? 'text-green-500' : level === 'err' ? 'text-destructive' : 'text-primary'
  return (
    <div className='flex items-baseline gap-1.5 py-[1px] font-mono text-[0.625rem] leading-[1.6] text-muted-foreground'>
      <span className='shrink-0 opacity-55'>{ts}</span>
      <span className={levelClass}>{children}</span>
    </div>
  )
}

export function FaultLog({ streamStatus, sessionId }: { streamStatus: string; sessionId?: string | undefined }) {
  const [open, setOpen] = useState(false)
  const clock = useClock()
  const now = format(clock, 'HH:mm:ss')
  const hasError = streamStatus === 'error'
  const statusVariant = hasError ? 'err' : streamStatus === 'ready' ? 'ok' : 'info'
  const statusLabel = hasError ? 'ERR' : streamStatus === 'ready' ? 'OK' : 'INIT'

  useEffect(() => {
    if (hasError) setOpen(true)
  }, [hasError])

  return (
    <Collapsible open={open} onOpenChange={setOpen} className='border-t border-border/50'>
      <CollapsibleTrigger asChild>
        <button
          type='button'
          className={cn(
            'flex w-full items-center gap-1.5 px-3 py-1.5 text-left transition-colors hover:bg-muted/40',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
            'font-mono text-[0.6875rem] font-bold text-muted-foreground'
          )}
          aria-expanded={open}
        >
          <span className={cn('transition-transform duration-150', open ? 'rotate-90' : 'rotate-0')} aria-hidden='true'>
            ›
          </span>
          <StatusChip variant={statusVariant} size='sm'>
            {statusLabel}
          </StatusChip>
          <span>transcoder log</span>
          <span className='ml-auto font-mono text-[0.6rem] text-muted-foreground/60'>最新: {now}</span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className='max-h-[140px] overflow-y-auto bg-[hsl(222_26%_7%)] px-3 py-2 [scrollbar-width:thin]'>
          <LogLine ts={now} level='info'>
            [session] initializing…
          </LogLine>
          {sessionId && (
            <LogLine ts={now} level='info'>
              [api] POST /api/streams/recording → 201
            </LogLine>
          )}
          {streamStatus === 'ready' && (
            <LogLine ts={now} level='ok'>
              [stream] session acquired
            </LogLine>
          )}
          {hasError && (
            <LogLine ts={now} level='err'>
              [stream] start failed
            </LogLine>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

import { Check, Copy, RefreshCw } from 'lucide-react'
import { forwardRef, useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { Subsystem } from '@/hooks/use-health'
import { useHealthLogs } from '@/hooks/use-health'
import { cn } from '@/lib/utils'

type Status = 'ok' | 'warn' | 'err'
type LevelFilter = 'all' | 'warn' | 'error'

export const LOG_SUBSYSTEMS: { value: Subsystem; label: string }[] = [
  { value: 'mirakc', label: 'MIRAKC' },
  { value: 'ffmpeg', label: 'FFMPEG' },
  { value: 'tuners', label: 'TUNERS' },
  { value: 'postgres', label: 'POSTGRES' }
]

const FILTERS: { value: LevelFilter; label: string }[] = [
  { value: 'all', label: 'すべて' },
  { value: 'warn', label: 'WARN+' },
  { value: 'error', label: 'ERROR' }
]

interface HealthLogViewerProps {
  subsystem: Subsystem
  onSubsystemChange: (subsystem: Subsystem) => void
  statuses: Partial<Record<Subsystem, Status>>
}

/** First subsystem reporting err, then warn; otherwise `mirakc`. */
export function pickInitialSubsystem(statuses: Partial<Record<Subsystem, Status>>): Subsystem {
  const order = LOG_SUBSYSTEMS.map((s) => s.value)
  return order.find((s) => statuses[s] === 'err') ?? order.find((s) => statuses[s] === 'warn') ?? 'mirakc'
}

function levelBadge(level: string): { label: string; variant: 'destructive' | 'warning' | 'secondary' | 'outline' } {
  switch (level) {
    case 'error':
      return { label: 'ERR', variant: 'destructive' }
    case 'warn':
      return { label: 'WARN', variant: 'warning' }
    case 'debug':
      return { label: 'DEBUG', variant: 'outline' }
    default:
      return { label: 'INFO', variant: 'secondary' }
  }
}

function messageClass(level: string): string {
  switch (level) {
    case 'error':
      return 'text-destructive'
    case 'warn':
      return 'text-amber-600 dark:text-amber-400'
    case 'debug':
      return 'text-muted-foreground'
    default:
      return 'text-foreground'
  }
}

function compactTime(ts: string): string {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ts
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function passes(level: string, filter: LevelFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'error') return level === 'error'
  return level === 'warn' || level === 'error'
}

function StatusDot({ status }: { status?: Status | undefined }) {
  if (status !== 'warn' && status !== 'err') return null
  return (
    <span
      role='img'
      aria-label={status === 'err' ? 'error' : 'warning'}
      className={cn('size-1.5 rounded-full', status === 'err' ? 'bg-destructive' : 'bg-amber-500')}
    />
  )
}

export const HealthLogViewer = forwardRef<HTMLDivElement, HealthLogViewerProps>(function HealthLogViewer(
  { subsystem, onSubsystemChange, statuses },
  ref
) {
  const [filter, setFilter] = useState<LevelFilter>('all')
  const [copied, setCopied] = useState(false)
  const { data, isPending, isError, isFetching, refetch } = useHealthLogs(subsystem)
  const lines = (data?.lines ?? []).filter((l) => passes(l.level, filter))

  const copy = async () => {
    const text = lines.map((l) => `${l.ts} [${l.level.toUpperCase()}] ${l.message}`).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      toast.success(`${lines.length} 行をコピーしました`)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error('コピーに失敗しました')
    }
  }

  return (
    <div ref={ref} className='flex scroll-mt-4 flex-col gap-2'>
      <Tabs value={subsystem} onValueChange={(v) => onSubsystemChange(v as Subsystem)}>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <TabsList>
            {LOG_SUBSYSTEMS.map((s) => (
              <TabsTrigger key={s.value} value={s.value} className='gap-1.5 font-mono text-xs'>
                {s.label}
                <StatusDot status={statuses[s.value]} />
              </TabsTrigger>
            ))}
          </TabsList>
          <div className='flex flex-wrap items-center gap-2'>
            <ToggleGroup
              type='single'
              variant='outline'
              size='sm'
              value={filter}
              onValueChange={(v) => v && setFilter(v as LevelFilter)}
              aria-label='ログレベル'
            >
              {FILTERS.map((f) => (
                <ToggleGroupItem key={f.value} value={f.value} className='px-2.5 text-xs'>
                  {f.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <span className='font-sans text-xs tabular-nums text-muted-foreground'>{lines.length} 行</span>
            <Button variant='outline' size='sm' onClick={() => void refetch()} disabled={isFetching}>
              <RefreshCw className={cn('size-3.5', isFetching && 'animate-spin')} aria-hidden='true' />
              再取得
            </Button>
            <Button variant='outline' size='sm' onClick={() => void copy()} disabled={lines.length === 0}>
              {copied ? (
                <Check className='size-3.5' aria-hidden='true' />
              ) : (
                <Copy className='size-3.5' aria-hidden='true' />
              )}
              コピー
            </Button>
          </div>
        </div>
      </Tabs>

      <div className='max-h-[420px] overflow-auto rounded-lg border border-border bg-card'>
        {isPending ? (
          <div className='flex flex-col gap-2 p-3'>
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className='h-4 w-full' />
            ))}
          </div>
        ) : isError && !data ? (
          <div className='flex flex-col items-center gap-3 px-3 py-10 text-center font-sans text-sm text-muted-foreground'>
            <p>ログを取得できませんでした</p>
            <Button variant='outline' size='sm' onClick={() => void refetch()} disabled={isFetching}>
              再試行
            </Button>
          </div>
        ) : lines.length === 0 ? (
          <p className='px-3 py-10 text-center font-sans text-sm text-muted-foreground'>ログはありません</p>
        ) : (
          <ul className='divide-y divide-border/40 font-mono text-xs leading-relaxed'>
            {lines.map((line, i) => {
              const badge = levelBadge(line.level)
              return (
                <li
                  // biome-ignore lint/suspicious/noArrayIndexKey: log lines have no stable key
                  key={i}
                  className='flex items-start gap-3 px-3 py-1.5 hover:bg-muted/40'
                >
                  <time title={line.ts} className='shrink-0 tabular-nums text-muted-foreground'>
                    {compactTime(line.ts)}
                  </time>
                  <Badge variant={badge.variant} className='w-[3.25rem] shrink-0 justify-center font-mono'>
                    {badge.label}
                  </Badge>
                  <span className={cn('min-w-0 flex-1 whitespace-pre-wrap break-words', messageClass(line.level))}>
                    {line.message}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
})

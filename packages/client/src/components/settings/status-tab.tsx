import { FileText } from 'lucide-react'
import * as React from 'react'
import { HealthLogViewer, pickInitialSubsystem } from '@/components/settings/health-log-tail'
import { fmtBytes, SectHead, type SubStatus } from '@/components/settings/settings-shared'
import { StatusChip } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'
import { type Subsystem, useHealth } from '@/hooks/use-health'
import { cn } from '@/lib/utils'

// ─── Diag row ────────────────────────────────────────────────────────────────

interface DiagRowProps {
  status: SubStatus
  name: string
  detail: string
  sub?: string
  extra?: React.ReactNode
  onViewLogs?: () => void
}

function DiagRow({ status, name, detail, sub, extra, onViewLogs }: DiagRowProps) {
  return (
    // Status is carried by the chip plus a subtle full-border tint — no
    // left-edge accent stripe.
    <div
      className={cn(
        'overflow-hidden rounded-lg border border-border bg-card',
        status === 'warn' && 'border-amber-500/40',
        status === 'err' && 'border-destructive/40'
      )}
    >
      <div className='flex items-start'>
        <div className='flex w-[56px] shrink-0 items-start justify-center px-0 pt-[14px]'>
          <StatusChip variant={status} size='sm'>
            {status.toUpperCase()}
          </StatusChip>
        </div>
        <div className='flex min-w-0 flex-1 flex-col gap-1 py-3 pr-4'>
          <div className='flex items-baseline justify-between gap-2'>
            <div className='min-w-0'>
              <p className='font-sans text-footnote font-bold uppercase tracking-[0.04em] text-muted-foreground'>
                {name}
              </p>
              <p className='font-sans text-subheadline text-foreground tabular-nums'>{detail}</p>
              {sub && <p className='font-sans text-footnote text-muted-foreground tabular-nums'>{sub}</p>}
              {extra}
            </div>
          </div>
        </div>
      </div>
      {onViewLogs && (
        <div className='flex justify-end px-2 pb-2'>
          <Button variant='ghost' size='sm' onClick={onViewLogs} className='text-muted-foreground'>
            <FileText className='size-3.5' aria-hidden='true' />
            ログを見る
          </Button>
        </div>
      )}
    </div>
  )
}

// mirakc names tuners like "PLEX PX-MLT8PE #1" — the trailing "#N" is a
// per-device index, not part of the model. Strip it and pick the most
// common model since typical setups ship one physical card.
export function primaryTunerModel(devices: { name: string; types: string[] }[]): string | null {
  if (devices.length === 0) return null
  const counts = new Map<string, { count: number; types: Set<string> }>()
  for (const d of devices) {
    const model = d.name.replace(/\s*#\d+\s*$/, '').trim() || d.name
    const entry = counts.get(model) ?? { count: 0, types: new Set() }
    entry.count += 1
    for (const t of d.types) entry.types.add(t)
    counts.set(model, entry)
  }
  // Highest count wins; ties keep insertion order so the first reported
  // model stays first.
  const [top] = [...counts.entries()].sort((a, b) => b[1].count - a[1].count)
  if (!top) return null
  const [model, { types }] = top
  return types.size > 0 ? `${model} · ${[...types].join('/')}` : model
}

// ─── Status tab ──────────────────────────────────────────────────────────────

export function StatusTab() {
  const { data, isError, isPending } = useHealth()
  const [selected, setSelected] = React.useState<Subsystem | null>(null)
  const viewerRef = React.useRef<HTMLDivElement>(null)
  const showLogs = (s: Subsystem) => {
    setSelected(s)
    viewerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  if (isPending) {
    return <div className='px-4 py-12 text-center font-sans text-body text-muted-foreground'>読み込み中…</div>
  }

  if (isError || !data) {
    return (
      <div className='px-4 py-12 text-center font-sans text-body text-muted-foreground'>
        ヘルスデータを取得できません
      </div>
    )
  }

  const diskPct =
    data.disk.breakdown.total > 0
      ? Math.round(((data.disk.breakdown.total - data.disk.breakdown.free) / data.disk.breakdown.total) * 100)
      : 0
  const statuses = {
    mirakc: data.mirakc.status,
    ffmpeg: data.ffmpeg.status,
    tuners: data.tuners.status,
    postgres: data.postgres.status
  }
  const tunerModel = primaryTunerModel(data.tuners.devices)

  return (
    <div className='mx-auto w-full max-w-[1360px] px-4 pb-10 font-sans sm:px-6'>
      <SectHead>ストリーミング / チューナー</SectHead>
      <div className='grid grid-cols-1 items-start gap-3 lg:grid-cols-2 xl:grid-cols-3'>
        <DiagRow
          status={data.mirakc.status}
          name='MIRAKC'
          detail={data.mirakc.detail}
          onViewLogs={() => showLogs('mirakc')}
        />
        <DiagRow
          status={data.ffmpeg.status}
          name='FFMPEG'
          detail={data.ffmpeg.detail}
          onViewLogs={() => showLogs('ffmpeg')}
        />
        <DiagRow
          status={data.tuners.status}
          name='TUNERS'
          detail={tunerModel ? `${tunerModel} · ${data.tuners.detail}` : data.tuners.detail}
          onViewLogs={() => showLogs('tuners')}
        />
      </div>

      <SectHead>システム</SectHead>
      <div className='grid grid-cols-1 items-start gap-3 lg:grid-cols-2 xl:grid-cols-3'>
        <DiagRow
          status={data.disk.status}
          name='DISK'
          detail={data.disk.detail}
          sub={`recordings ${fmtBytes(data.disk.breakdown.recordings)} · hls tmp ${fmtBytes(data.disk.breakdown.hlsTmpfs)}`}
          extra={
            <div className='mt-1.5 w-full max-w-[220px]'>
              <div className='h-[3px] overflow-hidden rounded-full bg-muted'>
                <div
                  className={cn('h-full', data.disk.status === 'ok' ? 'bg-success' : 'bg-amber-500')}
                  style={{ width: `${diskPct}%` }}
                />
              </div>
              {data.disk.status !== 'ok' && (
                <p className='mt-1 font-sans text-footnote tabular-nums text-amber-500'>{diskPct}% used</p>
              )}
            </div>
          }
        />
        <DiagRow
          status={data.postgres.status}
          name='POSTGRES'
          detail={data.postgres.detail}
          onViewLogs={() => showLogs('postgres')}
        />
        <DiagRow status='ok' name='RUNTIME' detail={`${data.runtime.name} ${data.runtime.version}`} />
      </div>

      <SectHead>診断ログ</SectHead>
      <HealthLogViewer
        ref={viewerRef}
        subsystem={selected ?? pickInitialSubsystem(statuses)}
        onSubsystemChange={setSelected}
        statuses={statuses}
      />
    </div>
  )
}

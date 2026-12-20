import type * as React from 'react'
import { HealthLogTail } from '@/components/settings/health-log-tail'
import { fmtBytes, SectHead, type SubStatus } from '@/components/settings/settings-shared'
import { StatusChip } from '@/components/shared/status-chip'
import { useHealth } from '@/hooks/use-health'
import { cn } from '@/lib/utils'

// ─── Diag row ────────────────────────────────────────────────────────────────

interface DiagRowProps {
  status: SubStatus
  name: string
  detail: string
  sub?: string
  extra?: React.ReactNode
  logTail?: React.ReactNode
}

function DiagRow({ status, name, detail, sub, extra, logTail }: DiagRowProps) {
  return (
    <div
      className={cn(
        'overflow-hidden rounded-[4px] border border-border bg-card',
        status === 'warn' && 'border-l-[3px] border-l-amber-500',
        status === 'err' && 'border-l-[3px] border-l-destructive'
      )}
    >
      <div className='flex items-start'>
        <div className='flex w-[52px] shrink-0 items-start justify-center border-r border-border/50 px-0 py-[9px]'>
          <StatusChip variant={status} size='sm'>
            {status.toUpperCase()}
          </StatusChip>
        </div>
        <div className='flex min-w-0 flex-1 flex-col gap-1 p-3'>
          <div className='flex items-baseline justify-between gap-2'>
            <div className='min-w-0'>
              <p className='font-sans text-footnote font-bold uppercase tracking-[0.04em] text-muted-foreground'>
                {name}
              </p>
              <p className='font-sans text-subheadline text-foreground'>{detail}</p>
              {sub && <p className='font-sans text-footnote text-muted-foreground'>{sub}</p>}
              {extra}
            </div>
          </div>
        </div>
      </div>
      {logTail}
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
  const { data, isError } = useHealth()

  if (isError || !data) {
    return (
      <div className='py-8 text-center font-sans text-body text-muted-foreground'>ヘルスデータを取得できません</div>
    )
  }

  const diskPct =
    data.disk.breakdown.total > 0
      ? Math.round(((data.disk.breakdown.total - data.disk.breakdown.free) / data.disk.breakdown.total) * 100)
      : 0
  const tunerModel = primaryTunerModel(data.tuners.devices)

  return (
    <div className='px-5 pb-10 font-sans max-[480px]:px-2.5'>
      <SectHead>Streaming</SectHead>
      <div className='grid grid-cols-1 items-start gap-2.5 lg:grid-cols-2 xl:grid-cols-3'>
        <DiagRow
          status={data.mirakc.status}
          name='MIRAKC'
          detail={data.mirakc.detail}
          logTail={<HealthLogTail subsystem='mirakc' status={data.mirakc.status} />}
        />
        <DiagRow
          status={data.ffmpeg.status}
          name='FFMPEG'
          detail={data.ffmpeg.detail}
          logTail={<HealthLogTail subsystem='ffmpeg' status={data.ffmpeg.status} />}
        />
        <DiagRow
          status={data.tuners.status}
          name='TUNERS'
          detail={tunerModel ? `${tunerModel} · ${data.tuners.detail}` : data.tuners.detail}
          logTail={<HealthLogTail subsystem='tuners' status={data.tuners.status} />}
        />
      </div>

      <SectHead>System</SectHead>
      <div className='grid grid-cols-1 items-start gap-2.5 lg:grid-cols-2'>
        <DiagRow
          status={data.disk.status}
          name='DISK'
          detail={data.disk.detail}
          sub={`recordings ${fmtBytes(data.disk.breakdown.recordings)} · hls tmp ${fmtBytes(data.disk.breakdown.hlsTmpfs)}`}
          extra={
            <div className='mt-1.5 w-full max-w-[220px]'>
              <div className='h-[3px] overflow-hidden rounded-[1px] bg-muted'>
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
          logTail={null}
        />
        <DiagRow
          status={data.postgres.status}
          name='POSTGRES'
          detail={data.postgres.detail}
          logTail={<HealthLogTail subsystem='postgres' status={data.postgres.status} />}
        />
        <DiagRow status='ok' name='RUNTIME' detail={`${data.runtime.name} ${data.runtime.version}`} logTail={null} />
      </div>
    </div>
  )
}

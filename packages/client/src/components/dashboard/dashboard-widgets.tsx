// Admin dashboard widgets: one elevated surface per panel, hairline rows inside (no box-in-box, no stripes).
import type { HealthResponse } from '@server/schemas/health.dto'
import type { Recording, RecordingSchedule } from '@server/schemas/recording.dto'
import { Link } from '@tanstack/react-router'
import { format } from 'date-fns'
import { ja } from 'date-fns/locale'
import { ChevronRight, Lock, TriangleAlert } from 'lucide-react'
import type * as React from 'react'
import { QualityNote } from '@/components/recording/recording-badges'
import { formatBytes, formatDuration } from '@/components/recording/recording-list-items'
import { StatusChip } from '@/components/shared/status-chip'
import { computeDiskUsagePct, computeTunerSummary, recordingProgress } from '@/lib/dashboard-stats'
import { cn } from '@/lib/utils'
import type { EncodeJob } from '@/types/encode-profile'

type SubStatus = 'ok' | 'warn' | 'err'

const STATUS_LABEL: Record<SubStatus, string> = { ok: '正常', warn: '注意', err: '異常' }
const STATUS_BORDER: Record<SubStatus, string> = {
  ok: 'border-border',
  warn: 'border-amber-500/40',
  err: 'border-destructive/40'
}
const BAR_TONE = { primary: 'bg-primary', warn: 'bg-amber-500', rec: 'bg-destructive' } as const

const ROW_CLS = 'flex items-center gap-3 border-b border-border/70 px-4 py-2.5 last:border-b-0'
const LINK_ROW_CLS = cn(
  ROW_CLS,
  'transition-colors hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none'
)

function fmtTime(iso: string, pattern = 'M/d(E) HH:mm'): string {
  return format(new Date(iso), pattern, { locale: ja })
}

// ─── Primitives ──────────────────────────────────────────────────────────────

function ProgressBar({ value, tone = 'primary' }: { value: number; tone?: keyof typeof BAR_TONE }) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100)
  return (
    <div className='h-[3px] w-full overflow-hidden rounded-full bg-muted' aria-hidden='true'>
      <div className={cn('h-full rounded-full transition-[width]', BAR_TONE[tone])} style={{ width: `${pct}%` }} />
    </div>
  )
}

interface PanelProps {
  title: string
  count?: number
  action?: { to: string; label: string }
  children: React.ReactNode
  className?: string
}

export function Panel({ title, count, action, children, className }: PanelProps) {
  return (
    <section className={cn('flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card', className)}>
      <header className='flex h-11 shrink-0 items-center gap-2 border-b border-border px-4'>
        <h2 className='text-subheadline font-semibold text-foreground'>{title}</h2>
        {count !== undefined && (
          <span className='rounded-full bg-muted px-1.5 text-caption font-semibold text-muted-foreground tabular-nums'>
            {count}
          </span>
        )}
        {action && (
          <Link
            {...({ to: action.to } as React.ComponentProps<typeof Link>)}
            className='ml-auto flex items-center gap-0.5 text-footnote font-medium text-primary hover:underline'
          >
            {action.label}
            <ChevronRight aria-hidden='true' className='size-3.5' />
          </Link>
        )}
      </header>
      <div className='flex-1'>{children}</div>
    </section>
  )
}

function EmptyRow({ children }: { children: React.ReactNode }) {
  return <p className='px-4 py-8 text-center text-footnote text-muted-foreground'>{children}</p>
}

// ─── System health strip ─────────────────────────────────────────────────────

interface MetricCardProps {
  label: string
  status: SubStatus
  value: React.ReactNode
  detail: React.ReactNode
  footer?: React.ReactNode
}

function MetricCard({ label, status, value, detail, footer }: MetricCardProps) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5 rounded-lg border bg-card px-4 py-3.5', STATUS_BORDER[status])}>
      <div className='flex items-center justify-between gap-2'>
        <span className='text-caption font-semibold uppercase tracking-[0.08em] text-muted-foreground'>{label}</span>
        <StatusChip variant={status} size='sm' dot>
          {STATUS_LABEL[status]}
        </StatusChip>
      </div>
      <div className='truncate text-[1.375rem] leading-tight font-bold text-foreground tabular-nums'>{value}</div>
      <p className='line-clamp-2 min-h-[2lh] text-footnote text-muted-foreground tabular-nums'>{detail}</p>
      {footer}
    </div>
  )
}

interface SystemHealthStripProps {
  health: HealthResponse | undefined
  canManageServer: boolean
  isPending: boolean
  isError: boolean
}

export function SystemHealthStrip({ health, canManageServer, isPending, isError }: SystemHealthStripProps) {
  if (!canManageServer) {
    return (
      <p className='rounded-lg border border-border bg-card px-4 py-3 text-footnote text-muted-foreground'>
        システム状態（チューナー・ストレージ・DB）は管理者のみ表示できます。
      </p>
    )
  }
  if (!health && isError && !isPending) {
    return (
      <p className='rounded-lg border border-destructive/40 bg-card px-4 py-3 text-footnote text-destructive'>
        ヘルスデータを取得できません。サーバーの稼働状況を確認してください。
      </p>
    )
  }
  if (!health) {
    return (
      <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4'>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className='h-[132px] animate-pulse rounded-lg border border-border bg-card' />
        ))}
      </div>
    )
  }

  const tuners = computeTunerSummary(health.tuners.devices)
  const { breakdown } = health.disk
  const diskPct = computeDiskUsagePct(breakdown)
  const dbStatuses = [health.postgres.status, health.ffmpeg.status]
  const dbStatus: SubStatus = dbStatuses.includes('err') ? 'err' : dbStatuses.includes('warn') ? 'warn' : 'ok'

  return (
    <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4'>
      <MetricCard
        label='Mirakc / EPG'
        status={health.mirakc.status}
        value={health.mirakc.version ? `v${health.mirakc.version}` : health.mirakc.status === 'ok' ? '接続中' : '—'}
        detail={health.mirakc.detail}
        footer={<p className='text-caption text-muted-foreground'>EPG は SSE と 15 分間隔で自動同期</p>}
      />
      <MetricCard
        label='チューナー'
        status={health.tuners.status}
        value={
          <>
            {tuners.free}
            <span className='text-body font-semibold text-muted-foreground'> / {tuners.total} 空き</span>
          </>
        }
        detail={tuners.types.length > 0 ? `${tuners.types.join(' · ')} · 使用中 ${tuners.busy}` : health.tuners.detail}
        footer={<ProgressBar value={tuners.total > 0 ? tuners.busy / tuners.total : 0} />}
      />
      <MetricCard
        label='ストレージ'
        status={health.disk.status}
        value={
          <>
            {diskPct}
            <span className='text-body font-semibold text-muted-foreground'>% 使用</span>
          </>
        }
        detail={`空き ${formatBytes(breakdown.free)} / ${formatBytes(breakdown.total)} · 録画 ${formatBytes(breakdown.recordings)}`}
        footer={<ProgressBar value={diskPct / 100} tone={health.disk.status === 'ok' ? 'primary' : 'warn'} />}
      />
      <MetricCard
        label='DB / FFmpeg'
        status={dbStatus}
        value={health.postgres.version ? `PG ${health.postgres.version}` : STATUS_LABEL[health.postgres.status]}
        detail={`${health.ffmpeg.detail} · ${health.runtime.name} ${health.runtime.version}`}
        footer={
          <Link to='/settings' className='text-caption font-medium text-primary hover:underline'>
            診断ログを表示
          </Link>
        }
      />
    </div>
  )
}

// ─── Active operations ───────────────────────────────────────────────────────

interface ActiveOperationsSectionProps {
  activeRecordings: Recording[]
  activeEncodeJobs: EncodeJob[]
  channelNames: Map<string, string>
  scheduleEnds: Map<string, string>
}

export function ActiveOperationsSection({
  activeRecordings,
  activeEncodeJobs,
  channelNames,
  scheduleEnds
}: ActiveOperationsSectionProps) {
  return (
    <div className='grid grid-cols-1 gap-4 lg:grid-cols-2'>
      <Panel
        title='録画中'
        count={activeRecordings.length}
        action={{ to: '/recordings/reservations', label: '予約一覧' }}
      >
        {activeRecordings.length === 0 ? (
          <EmptyRow>現在録画中の番組はありません</EmptyRow>
        ) : (
          activeRecordings.map((rec) => {
            const endAt = scheduleEnds.get(rec.scheduleId)
            const progress = recordingProgress(rec.startedAt, endAt)
            return (
              <Link
                key={rec.id}
                to='/recordings/$id'
                params={{ id: rec.id }}
                className={cn(LINK_ROW_CLS, 'flex-col items-stretch gap-1.5')}
              >
                <div className='flex min-w-0 items-center gap-2'>
                  <StatusChip variant='rec' size='sm' dot>
                    REC
                  </StatusChip>
                  <span className='min-w-0 flex-1 truncate text-subheadline font-medium text-foreground'>
                    {rec.title}
                  </span>
                  <QualityNote rec={rec} className='text-caption' />
                </div>
                <div className='flex items-center gap-3 text-footnote text-muted-foreground tabular-nums'>
                  <span className='truncate'>{channelNames.get(rec.channelId) ?? rec.channelId}</span>
                  <span className='ml-auto shrink-0'>
                    {fmtTime(rec.startedAt, 'HH:mm')} – {endAt ? fmtTime(endAt, 'HH:mm') : '—'}
                  </span>
                </div>
                {progress !== null && <ProgressBar value={progress} tone='rec' />}
              </Link>
            )
          })
        )}
      </Panel>

      <Panel
        title='エンコード進行中'
        count={activeEncodeJobs.length}
        action={{ to: '/recordings/encoding', label: 'キュー' }}
      >
        {activeEncodeJobs.length === 0 ? (
          <EmptyRow>実行中・待機中のエンコードジョブはありません</EmptyRow>
        ) : (
          activeEncodeJobs.slice(0, 6).map((job) => (
            <div key={job.id} className={cn(ROW_CLS, 'flex-col items-stretch gap-1.5')}>
              <div className='flex min-w-0 items-center gap-2'>
                <StatusChip variant={job.status === 'running' ? 'info' : 'sched'} size='sm'>
                  {job.status === 'running' ? 'RUN' : 'WAIT'}
                </StatusChip>
                <span className='min-w-0 flex-1 truncate text-subheadline font-medium text-foreground'>
                  {job.recordingTitle ?? job.recordingId}
                </span>
                <span className='shrink-0 text-footnote font-semibold text-foreground tabular-nums'>
                  {Math.round(job.progress)}%
                </span>
              </div>
              <div className='flex items-center gap-3 text-footnote text-muted-foreground tabular-nums'>
                <span className='truncate'>{job.profileName ?? '既定プロファイル'}</span>
                {job.originalSizeBytes !== null && (
                  <span className='ml-auto shrink-0'>{formatBytes(job.originalSizeBytes)}</span>
                )}
              </div>
              <ProgressBar value={job.progress / 100} />
            </div>
          ))
        )}
      </Panel>
    </div>
  )
}

// ─── Recent & upcoming ───────────────────────────────────────────────────────

interface RecentAndUpcomingSectionProps {
  recentRecordings: Recording[]
  upcomingSchedules: RecordingSchedule[]
  channelNames: Map<string, string>
  ruleNames: Map<string, string>
  warningRecordingCount: number
  failedScheduleCount: number
}

export function RecentAndUpcomingSection({
  recentRecordings,
  upcomingSchedules,
  channelNames,
  ruleNames,
  warningRecordingCount,
  failedScheduleCount
}: RecentAndUpcomingSectionProps) {
  return (
    <div className='grid grid-cols-1 gap-4 lg:grid-cols-2'>
      <Panel title='最近の録画' action={{ to: '/recordings/completed', label: 'すべて表示' }}>
        {warningRecordingCount > 0 && (
          <p className='flex items-center gap-1.5 border-b border-border/70 bg-amber-500/6 px-4 py-2 text-footnote text-amber-700 dark:text-amber-400'>
            <TriangleAlert aria-hidden='true' className='size-3.5' />
            <span className='tabular-nums'>{warningRecordingCount}</span> 件の録画に品質警告（Drop / Error /
            欠損）があります
          </p>
        )}
        {recentRecordings.length === 0 ? (
          <EmptyRow>録画はまだありません</EmptyRow>
        ) : (
          recentRecordings.map((rec) => (
            <Link key={rec.id} to='/recordings/$id' params={{ id: rec.id }} className={LINK_ROW_CLS}>
              <div className='min-w-0 flex-1'>
                <div className='flex min-w-0 items-center gap-1.5'>
                  {rec.status === 'failed' && (
                    <StatusChip variant='err' size='sm'>
                      FAIL
                    </StatusChip>
                  )}
                  {rec.protected && <Lock aria-label='保護' className='size-3 shrink-0 text-muted-foreground' />}
                  <span className='truncate text-subheadline font-medium text-foreground'>{rec.title}</span>
                </div>
                <div className='mt-0.5 flex min-w-0 items-center gap-2 text-footnote text-muted-foreground tabular-nums'>
                  <span className='shrink-0'>{fmtTime(rec.startedAt)}</span>
                  <span className='truncate'>{channelNames.get(rec.channelId) ?? rec.channelId}</span>
                  <QualityNote rec={rec} className='text-caption' />
                </div>
              </div>
              <div className='shrink-0 text-right text-footnote text-muted-foreground tabular-nums'>
                <div>{rec.sizeBytes !== null ? formatBytes(rec.sizeBytes) : '—'}</div>
                <div>{rec.durationSec !== null ? formatDuration(rec.durationSec) : ''}</div>
              </div>
            </Link>
          ))
        )}
      </Panel>

      <Panel title='今後の予約' action={{ to: '/recordings/reservations', label: '予約管理' }}>
        {failedScheduleCount > 0 && (
          <Link
            to='/recordings/reservations'
            className='flex items-center gap-1.5 border-b border-border/70 bg-destructive/6 px-4 py-2 text-footnote text-destructive hover:underline'
          >
            <TriangleAlert aria-hidden='true' className='size-3.5' />
            <span className='tabular-nums'>{failedScheduleCount}</span> 件の予約が失敗・競合しています
          </Link>
        )}
        {upcomingSchedules.length === 0 ? (
          <EmptyRow>今後の予約はありません</EmptyRow>
        ) : (
          upcomingSchedules.map((s) => (
            <div key={s.id} className={ROW_CLS}>
              <div className='w-[92px] shrink-0 text-footnote leading-tight text-muted-foreground tabular-nums'>
                <div className='font-semibold text-foreground'>{fmtTime(s.startAt, 'M/d(E)')}</div>
                <div>
                  {fmtTime(s.startAt, 'HH:mm')}–{fmtTime(s.endAt, 'HH:mm')}
                </div>
              </div>
              <div className='min-w-0 flex-1'>
                <p className='truncate text-subheadline font-medium text-foreground'>{s.title}</p>
                <p className='truncate text-footnote text-muted-foreground'>
                  {channelNames.get(s.channelId) ?? s.channelId}
                </p>
              </div>
              {s.ruleId ? (
                <StatusChip variant='info' size='sm' className='max-w-[120px] truncate normal-case'>
                  {ruleNames.get(s.ruleId) ?? 'ルール'}
                </StatusChip>
              ) : (
                <StatusChip variant='muted' size='sm'>
                  手動
                </StatusChip>
              )}
            </div>
          ))
        )}
      </Panel>
    </div>
  )
}

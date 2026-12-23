import { createFileRoute, Link } from '@tanstack/react-router'
import { format } from 'date-fns'
import { ja } from 'date-fns/locale'
import { TriangleAlert, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { RetryEncodeButton } from '@/components/recording/encode-retry-dialog'
import { EncodeTriggerDialog } from '@/components/recording/encode-trigger-dialog'
import { formatBytes } from '@/components/recording/recording-list-items'
import { RecordingsReserveAction } from '@/components/recording/recordings-reserve-action'
import { SegmentedFilter } from '@/components/shared/segmented-filter'
import { StatusChip, type StatusVariant } from '@/components/shared/status-chip'
import { PageHeader } from '@/components/shell/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { isActiveEncodeStatus, useCancelEncodeJob, useEncodeQueue } from '@/hooks/use-encode-jobs'
import { useRecordingEvents } from '@/hooks/use-recordings'
import { cn } from '@/lib/utils'
import type { EncodeJob, EncodeJobStatus } from '@/types/encode-profile'

export const Route = createFileRoute('/recordings/encoding')({
  component: EncodePage
})

type JobFilter = 'active' | 'completed' | 'failed' | 'all'

const FILTER_MATCH: Record<JobFilter, (s: EncodeJobStatus) => boolean> = {
  active: isActiveEncodeStatus,
  completed: (s) => s === 'completed',
  failed: (s) => s === 'failed' || s === 'cancelled',
  all: () => true
}

const EMPTY_MESSAGES: Record<JobFilter, string> = {
  active: '進行中のジョブはありません',
  completed: '完了したジョブはありません',
  failed: '失敗・キャンセルされたジョブはありません',
  all: 'エンコードジョブはありません'
}

const STATUS_META: Record<EncodeJobStatus, { label: string; variant: StatusVariant }> = {
  pending: { label: '待機中', variant: 'sched' },
  running: { label: 'エンコード中', variant: 'info' },
  completed: { label: '完了', variant: 'ok' },
  failed: { label: '失敗', variant: 'err' },
  cancelled: { label: 'キャンセル', variant: 'muted' }
}

const TIMING_LABELS: Record<EncodeJob['timing'], string> = { immediate: '今すぐ', idle: 'アイドル時' }

function sizeDelta(job: EncodeJob): string | null {
  if (job.originalSizeBytes === null) return null
  const from = formatBytes(job.originalSizeBytes)
  if (job.encodedSizeBytes === null) return from
  const pct = job.originalSizeBytes > 0 ? Math.round((1 - job.encodedSizeBytes / job.originalSizeBytes) * 100) : 0
  return `${from} → ${formatBytes(job.encodedSizeBytes)}${pct > 0 ? ` (−${pct}%)` : ''}`
}

function timeLabel(job: EncodeJob): string {
  const fmt = (iso: string) => format(new Date(iso), 'M/d HH:mm', { locale: ja })
  if (job.completedAt) return `${fmt(job.completedAt)} 終了`
  if (job.startedAt) return `${fmt(job.startedAt)} 開始`
  return `${fmt(job.createdAt)} 登録`
}

function CancelJobButton({ job }: { job: EncodeJob }) {
  const cancel = useCancelEncodeJob()
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant='ghost'
          size='sm'
          className='h-7 gap-1 px-2 text-caption font-semibold text-muted-foreground hover:text-destructive'
          disabled={cancel.isPending}
          aria-label={`${job.recordingTitle ?? 'ジョブ'} をキャンセル`}
        >
          <X className='size-3.5' />
          キャンセル
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>ジョブをキャンセルしますか？</AlertDialogTitle>
          <AlertDialogDescription>
            「{job.recordingTitle ?? job.recordingId}」のエンコードを中止します。元の録画ファイルはそのまま残ります。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className='text-footnote'>戻る</AlertDialogCancel>
          <AlertDialogAction variant='destructive' className='text-footnote' onClick={() => cancel.mutate(job.id)}>
            ジョブをキャンセル
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function EncodeRow({ job, onPickProfile }: { job: EncodeJob; onPickProfile: (job: EncodeJob) => void }) {
  const meta = STATUS_META[job.status]
  const active = isActiveEncodeStatus(job.status)
  const percent = Math.round(Math.min(100, Math.max(0, job.progress)))
  const size = sizeDelta(job)

  return (
    <div className='flex items-center gap-3 border-b border-border/70 px-4 py-3 transition-colors hover:bg-muted/40'>
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        <div className='flex items-center gap-2'>
          <StatusChip variant={meta.variant} dot={job.status === 'running'} size='sm' className='shrink-0'>
            {meta.label}
          </StatusChip>
          <Link
            to='/recordings/$id'
            params={{ id: job.recordingId }}
            className='min-w-0 flex-1 truncate text-subheadline font-semibold text-foreground hover:underline'
          >
            {job.recordingTitle ?? job.recordingId}
          </Link>
        </div>

        <p className='truncate text-footnote tabular-nums text-muted-foreground'>
          {job.profileName ?? '既定プロファイル'} · {TIMING_LABELS[job.timing]}
          {size && ` · ${size}`}
          {job.deleteOriginal && <span className='text-amber-600 dark:text-amber-400'> · 元ファイル削除</span>}
          {` · ${timeLabel(job)}`}
        </p>

        {active && (
          <div className='mt-1 flex items-center gap-2'>
            <div
              role='progressbar'
              aria-label='エンコード進捗'
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className='h-[3px] flex-1 overflow-hidden rounded-full bg-muted'
            >
              <div
                className={cn(
                  'h-full rounded-full transition-[width]',
                  job.status === 'running' ? 'bg-primary' : 'bg-muted-foreground/40'
                )}
                style={{ width: `${percent}%` }}
              />
            </div>
            <span className='w-9 shrink-0 text-right text-caption tabular-nums text-muted-foreground'>{percent}%</span>
          </div>
        )}

        {job.status === 'failed' && job.errorReason && (
          <p className='line-clamp-2 text-caption text-destructive' title={job.errorReason}>
            {job.errorReason}
          </p>
        )}
      </div>

      {active && <CancelJobButton job={job} />}
      {(job.status === 'failed' || job.status === 'cancelled') && (
        <RetryEncodeButton job={job} onPickProfile={onPickProfile} />
      )}
    </div>
  )
}

function EncodePage() {
  const [formOpen, setFormOpen] = useState(false)
  const [filter, setFilter] = useState<JobFilter>('active')
  const [pickTarget, setPickTarget] = useState<EncodeJob | null>(null)
  const { jobs, isPending, isError } = useEncodeQueue()

  // Live progress: `encode-job-updated` SSE events patch the job cache in place.
  useRecordingEvents()

  const counts = useMemo(() => {
    const c: Record<JobFilter, number> = { active: 0, completed: 0, failed: 0, all: jobs.length }
    for (const j of jobs) {
      if (FILTER_MATCH.active(j.status)) c.active += 1
      else if (FILTER_MATCH.completed(j.status)) c.completed += 1
      else c.failed += 1
    }
    return c
  }, [jobs])

  const visibleJobs = useMemo(() => {
    const match = FILTER_MATCH[filter]
    // Running first, then pending, then everything else newest first.
    const rank = (s: EncodeJobStatus) => (s === 'running' ? 0 : s === 'pending' ? 1 : 2)
    return jobs
      .filter((j) => match(j.status))
      .sort((a, b) => rank(a.status) - rank(b.status) || b.createdAt.localeCompare(a.createdAt))
  }, [jobs, filter])

  const tabs = [
    { value: 'active' as const, label: `進行中 ${counts.active}` },
    { value: 'completed' as const, label: `完了 ${counts.completed}` },
    { value: 'failed' as const, label: `失敗・取消 ${counts.failed}` },
    { value: 'all' as const, label: `すべて ${counts.all}` }
  ]

  const header = (
    <PageHeader ariaLabel='エンコードヘッダー' className='border-b border-border'>
      <div className='flex h-full w-[480px] max-w-full self-stretch'>
        <SegmentedFilter ariaLabel='エンコード状態' tabs={tabs} value={filter} onChange={setFilter} />
      </div>
    </PageHeader>
  )

  if (isPending) {
    return (
      <>
        {header}
        <div className='flex flex-col gap-1 p-4'>
          {Array.from({ length: 4 }).map((_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: stable skeleton
            <Skeleton key={i} className='h-[72px] w-full rounded' />
          ))}
        </div>
      </>
    )
  }

  if (isError) {
    return (
      <>
        {header}
        <div className='p-4'>
          <Alert variant='destructive'>
            <TriangleAlert />
            <AlertTitle>データの取得に失敗しました</AlertTitle>
            <AlertDescription>エンコードキューを読み込めませんでした。再度お試しください。</AlertDescription>
          </Alert>
        </div>
      </>
    )
  }

  return (
    <>
      {header}
      <div className='flex-1 overflow-y-auto pb-16'>
        {visibleJobs.length === 0 ? (
          <div className='px-4 py-12'>
            <p className='text-footnote text-muted-foreground'>{EMPTY_MESSAGES[filter]}</p>
          </div>
        ) : (
          <div className='mx-auto w-full max-w-[1360px] border-t border-border/70'>
            {visibleJobs.map((j) => (
              <EncodeRow key={j.id} job={j} onPickProfile={setPickTarget} />
            ))}
          </div>
        )}
      </div>

      <EncodeTriggerDialog
        recording={
          pickTarget ? { id: pickTarget.recordingId, title: pickTarget.recordingTitle ?? pickTarget.recordingId } : null
        }
        onOpenChange={(open) => !open && setPickTarget(null)}
      />
      <RecordingsReserveAction open={formOpen} onOpenChange={setFormOpen} />
    </>
  )
}

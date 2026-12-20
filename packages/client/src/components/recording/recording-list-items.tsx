import type { Recording, RecordingSchedule } from '@server/schemas/recording.dto'
import { Link } from '@tanstack/react-router'
import { format, intervalToDuration } from 'date-fns'
import { ja } from 'date-fns/locale'
import { FileCog, Play, Trash2 } from 'lucide-react'
import { useState } from 'react'
import {
  isWatched,
  QualityNote,
  WatchedBadge,
  WatchProgressBar,
  watchRatio
} from '@/components/recording/recording-badges'
import { StatusChip } from '@/components/shared/status-chip'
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
import { useDeleteRecording } from '@/hooks/use-recordings'

export function formatDuration(sec: number): string {
  const dur = intervalToDuration({ start: 0, end: sec * 1000 })
  const h = String(dur.hours ?? 0).padStart(2, '0')
  const m = String(dur.minutes ?? 0).padStart(2, '0')
  const s = String(dur.seconds ?? 0).padStart(2, '0')
  return `${h}:${m}:${s}`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`
}

function DeleteScheduleButton({ scheduleId }: { scheduleId: string }) {
  const { mutate, isPending } = useDeleteRecording()
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant='ghost'
          size='sm'
          className='h-7 gap-1 px-2 text-caption font-bold text-destructive hover:bg-destructive/10 hover:text-destructive'
          disabled={isPending}
          aria-label='予約キャンセル'
        >
          <Trash2 className='size-3' />
          取消
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>予約を削除しますか？</AlertDialogTitle>
          <AlertDialogDescription>この操作は元に戻せません。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className='text-footnote'>キャンセル</AlertDialogCancel>
          <AlertDialogAction variant='destructive' className='text-footnote' onClick={() => mutate(scheduleId)}>
            削除
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

interface ScheduleRowProps {
  schedule: RecordingSchedule & { ruleId?: string | null; failureReason?: string | null }
  ruleNameMap: Map<string, string>
}

export function ScheduleRow({ schedule, ruleNameMap }: ScheduleRowProps) {
  const startLabel = format(new Date(schedule.startAt), 'yyyy-MM-dd HH:mm', { locale: ja })
  const endLabel = format(new Date(schedule.endAt), 'HH:mm', { locale: ja })
  const durationMs = new Date(schedule.endAt).getTime() - new Date(schedule.startAt).getTime()
  const durationMin = Math.round(durationMs / 60_000)
  const h = Math.floor(durationMin / 60)
  const m = durationMin % 60
  const durationLabel = h > 0 ? `${h}h${m > 0 ? `${m}m` : ''}` : `${m}m`
  const ruleId = (schedule as { ruleId?: string | null }).ruleId
  const ruleName = ruleId ? ruleNameMap.get(ruleId) : null
  const isFailed = schedule.status === 'failed'

  return (
    <div className='flex items-stretch border-b border-border bg-card transition-colors hover:bg-muted/50'>
      <div className={`w-[3px] shrink-0 ${isFailed ? 'bg-destructive/50' : 'bg-amber-500'}`} />
      <div className='flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5'>
        <span className='truncate text-subheadline font-semibold text-foreground'>{schedule.title}</span>
        <div className='flex flex-wrap items-center gap-2'>
          {isFailed ? (
            <StatusChip variant='err' size='sm'>
              失敗
            </StatusChip>
          ) : schedule.status === 'recording' ? (
            <StatusChip variant='rec' dot size='sm'>
              録画中
            </StatusChip>
          ) : (
            <StatusChip variant='sched' size='sm'>
              予約
            </StatusChip>
          )}
          <span className='text-caption text-muted-foreground'>{schedule.channelId}</span>
          <span className='text-caption text-muted-foreground'>
            {startLabel}〜{endLabel}
          </span>
          <span className='text-caption text-muted-foreground'>{durationLabel}</span>
          {ruleId && ruleName ? (
            <Link to='/recordings/rules/$id' params={{ id: ruleId }}>
              <StatusChip variant='info' size='sm' className='cursor-pointer hover:opacity-80'>
                ルール: {ruleName}
              </StatusChip>
            </Link>
          ) : ruleId ? (
            <StatusChip variant='info' size='sm'>
              ルール
            </StatusChip>
          ) : (
            <StatusChip variant='muted' size='sm'>
              手動
            </StatusChip>
          )}
          {isFailed && (schedule as { failureReason?: string | null }).failureReason && (
            <span className='text-caption2 text-destructive'>
              {(schedule as { failureReason?: string | null }).failureReason}
            </span>
          )}
        </div>
      </div>
      {!isFailed && (
        <div className='flex shrink-0 items-center gap-1 px-2'>
          <DeleteScheduleButton scheduleId={schedule.id} />
        </div>
      )}
    </div>
  )
}

export function RecordingRow({ rec }: { rec: Recording }) {
  const elapsed = rec.startedAt
    ? `${Math.round((Date.now() - new Date(rec.startedAt).getTime()) / 60_000)} 分経過`
    : null
  const pct =
    rec.durationSec && rec.startedAt
      ? Math.min(100, ((Date.now() - new Date(rec.startedAt).getTime()) / (rec.durationSec * 1000)) * 100)
      : null

  return (
    <div className='flex items-stretch border-b border-border bg-card transition-colors hover:bg-muted/50'>
      <div className='w-[3px] shrink-0 bg-destructive' />
      <div className='flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5'>
        <span className='truncate text-subheadline font-semibold text-foreground'>{rec.title}</span>
        <div className='flex flex-wrap items-center gap-2'>
          <StatusChip variant='rec' dot size='sm'>
            録画中
          </StatusChip>
          <span className='text-caption text-muted-foreground'>{rec.channelId}</span>
          {elapsed && <span className='text-caption text-destructive'>{elapsed}</span>}
          <QualityNote rec={rec} className='text-caption' />
        </div>
        {pct !== null && (
          <div className='mt-1 h-[2px] overflow-hidden rounded-full bg-muted'>
            <div className='h-full bg-destructive transition-all' style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      {/* Chase playback: the server streams the growing file while recording continues. */}
      <div className='flex shrink-0 items-center px-2'>
        <Button asChild variant='outline' size='sm' className='h-7 gap-1 px-2.5 text-caption font-semibold'>
          <Link to='/recordings/$id' params={{ id: rec.id }} aria-label={`${rec.title} を追っかけ再生`}>
            <Play className='size-3 fill-current' />
            追っかけ再生
          </Link>
        </Button>
      </div>
    </div>
  )
}

interface DoneCardProps {
  rec: Recording
  /** Friendly channel name to show under the title (e.g. "NHK総合"). */
  channelName?: string | undefined
  /** Opens the manual encode dialog; omitted → no encode action. */
  onEncode?: ((rec: Recording) => void) | undefined
}

export function DoneCard({ rec, channelName, onEncode }: DoneCardProps) {
  const dateLabel = rec.endedAt ? format(new Date(rec.endedAt), 'yyyy/M/d', { locale: ja }) : '—'
  const durationLabel = rec.durationSec ? formatDuration(rec.durationSec) : null
  const sizeLabel = rec.sizeBytes ? formatBytes(rec.sizeBytes) : null
  // Remember which URL failed so a new `?v=` URL (SSE thumbnail-ready) retries automatically.
  const [failedThumbUrl, setFailedThumbUrl] = useState<string | null>(null)
  const thumbUrl = rec.thumbnailUrl && rec.thumbnailUrl !== failedThumbUrl ? rec.thumbnailUrl : null
  const watched = isWatched(rec)
  const ratio = watched ? null : watchRatio(rec)

  return (
    <div className='group/card flex flex-col gap-2'>
      <Link
        to='/recordings/$id'
        params={{ id: rec.id }}
        className='group flex flex-col gap-2 focus-visible:outline-none'
      >
        {/* 16:9 thumbnail with YouTube-style rounding. Flat muted fill
          when no image is available. */}
        <div className='relative aspect-video w-full overflow-hidden rounded-xl bg-muted transition-[border-radius] group-hover:rounded-lg group-focus-visible:rounded-lg group-focus-visible:ring-2 group-focus-visible:ring-ring'>
          {thumbUrl && (
            <img
              src={thumbUrl}
              alt=''
              loading='lazy'
              decoding='async'
              onError={() => setFailedThumbUrl(thumbUrl)}
              className='absolute inset-0 h-full w-full object-cover'
            />
          )}
          {watched && <WatchedBadge className='absolute left-2 top-2' />}
          {durationLabel && (
            <span className='absolute right-2 bottom-2 rounded-md bg-foreground/85 px-1.5 py-0.5 text-caption font-semibold tabular-nums text-background'>
              {durationLabel}
            </span>
          )}
          <WatchProgressBar ratio={ratio} />
        </div>
      </Link>

      {/* Meta rows — title, channel, date + size. Matches YouTube's
          two-line title + muted metadata below. The encode action sits
          beside (not inside) the link so it stays a valid, separate control. */}
      <div className='flex items-start gap-1 px-0.5'>
        <Link
          to='/recordings/$id'
          params={{ id: rec.id }}
          tabIndex={-1}
          className='flex min-w-0 flex-1 flex-col gap-0.5'
        >
          <h3 className='line-clamp-2 text-subheadline font-semibold leading-[1.3] text-foreground'>{rec.title}</h3>
          {channelName && <p className='truncate text-footnote text-muted-foreground'>{channelName}</p>}
          <p className='flex min-w-0 items-center gap-1.5 text-footnote text-muted-foreground'>
            <span className='truncate'>
              {dateLabel}
              {sizeLabel && ` · ${sizeLabel}`}
            </span>
            {rec.encodedProfileId && <span className='shrink-0'>· 変換済</span>}
            <QualityNote rec={rec} />
          </p>
        </Link>
        {onEncode && (
          <Button
            variant='ghost'
            size='icon'
            className='size-8 shrink-0 text-muted-foreground opacity-70 hover:text-foreground group-hover/card:opacity-100'
            aria-label={`${rec.title} をエンコード`}
            title='エンコード'
            onClick={() => onEncode(rec)}
          >
            <FileCog className='size-4' />
          </Button>
        )}
      </div>
    </div>
  )
}

export function FailedRecordingRow({ rec }: { rec: Recording }) {
  const [open, setOpen] = useState(false)
  const dateLabel = rec.startedAt ? format(new Date(rec.startedAt), 'yyyy-MM-dd HH:mm', { locale: ja }) : '—'

  return (
    <div className='border-b border-border bg-card'>
      <button
        type='button'
        className='flex w-full items-stretch text-left transition-colors hover:bg-muted/50'
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <div className='w-[3px] shrink-0 bg-destructive/50' />
        <div className='flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5'>
          <span className='truncate text-subheadline font-semibold text-foreground'>{rec.title}</span>
          <div className='flex flex-wrap items-center gap-2'>
            <StatusChip variant='err' size='sm'>
              失敗
            </StatusChip>
            <span className='text-caption text-muted-foreground'>{rec.channelId}</span>
            <span className='text-caption text-muted-foreground'>{dateLabel}</span>
            <span className='text-caption text-destructive'>{open ? '▲ ログ' : '▼ ログ'}</span>
          </div>
        </div>
      </button>
      {open && (
        <div className='border-t border-border bg-muted/40 px-4 py-2 pl-[19px]'>
          <p className='text-caption2 text-destructive'>録画に失敗しました</p>
          <p className='text-caption2 text-muted-foreground'>開始時刻: {rec.startedAt}</p>
          {rec.filePath && <p className='text-caption2 text-muted-foreground'>ファイル: {rec.filePath}</p>}
        </div>
      )}
    </div>
  )
}

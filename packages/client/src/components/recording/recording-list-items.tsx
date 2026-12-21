import type { Recording, RecordingSchedule } from '@server/schemas/recording.dto'
import { Link } from '@tanstack/react-router'
import { format, intervalToDuration } from 'date-fns'
import { ja } from 'date-fns/locale'
import { Download, FileCog, ShieldCheck, Trash2 } from 'lucide-react'
import type * as React from 'react'
import { QualityNote } from '@/components/recording/recording-badges'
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
import { useCanManageServer } from '@/hooks/use-auth'
import { useDeleteRecording, useDeleteRecordingFile } from '@/hooks/use-recordings'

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

const ROW_CLS = 'flex items-center gap-3 border-b border-border/70 px-4 py-3 transition-colors hover:bg-muted/40'
const ACTION_CLS = 'h-7 gap-1 px-2 text-caption font-semibold'
const DESTRUCTIVE_CLS = 'text-destructive hover:bg-destructive/10 hover:text-destructive'

/** Confirmation dialog for cancelling a pending schedule or stopping an active recording. */
function ConfirmScheduleAction({
  scheduleId,
  label,
  title,
  description
}: {
  scheduleId: string
  label: string
  title: string
  description: string
}) {
  const { mutate, isPending } = useDeleteRecording()
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant='ghost' size='sm' className={`${ACTION_CLS} ${DESTRUCTIVE_CLS}`} disabled={isPending}>
          <Trash2 className='size-3' />
          {label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className='text-footnote'>戻る</AlertDialogCancel>
          <AlertDialogAction variant='destructive' className='text-footnote' onClick={() => mutate(scheduleId)}>
            {label}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * Confirm-and-delete dialog for a stored recording (`DELETE /api/recordings/:id`).
 * Protected recordings can only be removed by admins via `?force=true`.
 */
export function DeleteRecordingDialog({
  rec,
  children,
  onDeleted
}: {
  rec: Pick<Recording, 'id' | 'title' | 'protected'>
  /** Trigger element (rendered via `asChild`). */
  children: React.ReactNode
  onDeleted?: () => void
}) {
  const canForce = useCanManageServer()
  const { mutate, isPending } = useDeleteRecordingFile()
  const blocked = rec.protected && !canForce
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>{children}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {rec.protected ? '保護された録画を削除しますか？' : '録画を削除しますか？'}
          </AlertDialogTitle>
          <AlertDialogDescription>
            「{rec.title}」の録画ファイルを削除します。この操作は元に戻せません。
            {rec.protected &&
              (blocked
                ? ' この録画は保護されているため、保護を解除するまで削除できません。'
                : ' 管理者権限で保護を無視して強制削除します。')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className='text-footnote'>キャンセル</AlertDialogCancel>
          <AlertDialogAction
            variant='destructive'
            className='text-footnote'
            disabled={blocked || isPending}
            onClick={() => mutate({ id: rec.id, force: rec.protected }, { onSuccess: () => onDeleted?.() })}
          >
            {rec.protected ? '強制削除' : '削除'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function durationMinutesLabel(startAt: string, endAt: string): string {
  const min = Math.max(0, Math.round((new Date(endAt).getTime() - new Date(startAt).getTime()) / 60_000))
  const h = Math.floor(min / 60)
  const m = min % 60
  return h > 0 ? `${h}h${m > 0 ? `${m}m` : ''}` : `${m}m`
}

interface ScheduleRowProps {
  schedule: RecordingSchedule
  ruleNameMap: Map<string, string>
  /** Friendly channel name; falls back to the raw channel id. */
  channelName?: string | undefined
}

export function ScheduleRow({ schedule, ruleNameMap, channelName }: ScheduleRowProps) {
  const startLabel = format(new Date(schedule.startAt), 'yyyy-MM-dd HH:mm', { locale: ja })
  const endLabel = format(new Date(schedule.endAt), 'HH:mm', { locale: ja })
  const { ruleId, failureReason } = schedule
  const ruleName = ruleId ? ruleNameMap.get(ruleId) : null
  const isFailed = schedule.status === 'failed'

  return (
    <div className={ROW_CLS}>
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        <span className='truncate text-subheadline font-semibold text-foreground'>{schedule.title}</span>
        <div className='flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground'>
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
          <span>{channelName ?? schedule.channelId}</span>
          <span className='tabular-nums'>
            {startLabel}〜{endLabel}
          </span>
          <span className='tabular-nums'>{durationMinutesLabel(schedule.startAt, schedule.endAt)}</span>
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
        </div>
        {isFailed && failureReason && <span className='text-caption text-destructive'>{failureReason}</span>}
      </div>
      {!isFailed && (
        <ConfirmScheduleAction
          scheduleId={schedule.id}
          label='取消'
          title='予約を取り消しますか？'
          description='この予約を削除します。この操作は元に戻せません。'
        />
      )}
    </div>
  )
}

/**
 * Progress (0–100) of an active recording. Prefers the associated schedule's window
 * (`startAt`→`endAt`, the planned program length) and falls back to the recording's `durationSec`.
 */
export function activeRecordingProgress(
  rec: Pick<Recording, 'startedAt' | 'durationSec'>,
  schedule: Pick<RecordingSchedule, 'startAt' | 'endAt'> | undefined,
  now: number
): number | null {
  const start = schedule ? new Date(schedule.startAt).getTime() : new Date(rec.startedAt).getTime()
  const total = schedule ? new Date(schedule.endAt).getTime() - start : (rec.durationSec ?? 0) * 1000
  if (!(total > 0)) return null
  return Math.min(100, Math.max(0, ((now - start) / total) * 100))
}

/** In-progress recording: status, elapsed time, link to the inspector and a stop action. */
export function RecordingRow({
  rec,
  schedule,
  now = Date.now(),
  channelName
}: {
  rec: Recording
  /** Schedule matched via `rec.scheduleId`; supplies the planned window for the progress bar. */
  schedule?: RecordingSchedule | undefined
  /** Epoch ms; the parent ticks this so elapsed time and progress stay live. */
  now?: number
  channelName?: string | undefined
}) {
  const elapsedMin = Math.max(0, Math.round((now - new Date(rec.startedAt).getTime()) / 60_000))
  const pct = activeRecordingProgress(rec, schedule, now)

  return (
    <div className={ROW_CLS}>
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        <span className='truncate text-subheadline font-semibold text-foreground'>{rec.title}</span>
        <div className='flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground'>
          <StatusChip variant='rec' dot size='sm'>
            録画中
          </StatusChip>
          <span>{channelName ?? rec.channelId}</span>
          <span className='tabular-nums text-destructive'>{elapsedMin} 分経過</span>
          <QualityNote rec={rec} className='text-caption' />
        </div>
        {pct !== null && (
          <div className='mt-1 h-[2px] overflow-hidden rounded-full bg-muted'>
            <div className='h-full bg-destructive transition-all' style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <Button asChild variant='ghost' size='sm' className={ACTION_CLS}>
        <Link to='/recordings/$id' params={{ id: rec.id }}>
          詳細
        </Link>
      </Button>
      <ConfirmScheduleAction
        scheduleId={rec.scheduleId}
        label='停止'
        title='録画を停止しますか？'
        description='録画を中止します。ここまでに録画された内容は保存されない場合があります。'
      />
    </div>
  )
}

function RecordedMeta({ rec, channelName }: { rec: Recording; channelName?: string | undefined }) {
  const dateLabel = format(new Date(rec.startedAt), 'yyyy-MM-dd HH:mm', { locale: ja })
  return (
    <div className='flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground'>
      <span>{channelName ?? rec.channelId}</span>
      <span className='tabular-nums'>{dateLabel}</span>
      {rec.durationSec ? <span className='tabular-nums'>{formatDuration(rec.durationSec)}</span> : null}
      {rec.sizeBytes ? <span className='tabular-nums'>{formatBytes(rec.sizeBytes)}</span> : null}
      {rec.encodedProfileId && <span>変換済</span>}
      <QualityNote rec={rec} />
    </div>
  )
}

interface RecordingAdminRowProps {
  rec: Recording
  channelName?: string | undefined
  /** Opens the manual encode dialog; omitted → no encode action. */
  onEncode?: ((rec: Recording) => void) | undefined
}

/** Borderless admin row for a completed recording: metadata, TS diagnostics and inline actions. */
export function RecordingAdminRow({ rec, channelName, onEncode }: RecordingAdminRowProps) {
  const hasFile = rec.filePath !== null
  return (
    <div className={ROW_CLS}>
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        <div className='flex min-w-0 items-center gap-2'>
          <StatusChip variant='done' size='sm' className='shrink-0'>
            完了
          </StatusChip>
          {rec.protected && (
            <span title='保護済み' className='shrink-0 text-primary'>
              <ShieldCheck aria-label='保護済み' className='size-3.5' />
            </span>
          )}
          <Link
            to='/recordings/$id'
            params={{ id: rec.id }}
            className='min-w-0 truncate text-subheadline font-semibold text-foreground hover:underline'
          >
            {rec.title}
          </Link>
        </div>
        <RecordedMeta rec={rec} channelName={channelName} />
      </div>
      <div className='flex shrink-0 items-center gap-0.5'>
        {onEncode && (
          <Button
            variant='ghost'
            size='icon'
            className='size-8 text-muted-foreground hover:text-foreground'
            aria-label={`${rec.title} をエンコード`}
            title='エンコード'
            disabled={!hasFile}
            onClick={() => onEncode(rec)}
          >
            <FileCog className='size-4' />
          </Button>
        )}
        {hasFile && (
          <Button
            asChild
            variant='ghost'
            size='icon'
            className='size-8 text-muted-foreground hover:text-foreground'
            title='ダウンロード'
          >
            <a href={`/api/recordings/${rec.id}/file`} download aria-label={`${rec.title} をダウンロード`}>
              <Download className='size-4' />
            </a>
          </Button>
        )}
        <DeleteRecordingDialog rec={rec}>
          <Button
            variant='ghost'
            size='icon'
            className={`size-8 ${DESTRUCTIVE_CLS}`}
            aria-label={`${rec.title} を削除`}
            title='削除'
          >
            <Trash2 className='size-4' />
          </Button>
        </DeleteRecordingDialog>
      </div>
    </div>
  )
}

export function FailedRecordingRow({ rec, channelName }: { rec: Recording; channelName?: string | undefined }) {
  const dateLabel = format(new Date(rec.startedAt), 'yyyy-MM-dd HH:mm', { locale: ja })
  return (
    <div className={ROW_CLS}>
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        <div className='flex min-w-0 items-center gap-2'>
          <StatusChip variant='err' size='sm' className='shrink-0'>
            失敗
          </StatusChip>
          <Link
            to='/recordings/$id'
            params={{ id: rec.id }}
            className='min-w-0 truncate text-subheadline font-semibold text-foreground hover:underline'
          >
            {rec.title}
          </Link>
        </div>
        <div className='flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground'>
          <span>{channelName ?? rec.channelId}</span>
          <span className='tabular-nums'>{dateLabel}</span>
          {rec.warningReason && <span className='text-destructive'>{rec.warningReason}</span>}
        </div>
      </div>
      <DeleteRecordingDialog rec={rec}>
        <Button
          variant='ghost'
          size='icon'
          className={`size-8 ${DESTRUCTIVE_CLS}`}
          aria-label={`${rec.title} を削除`}
          title='削除'
        >
          <Trash2 className='size-4' />
        </Button>
      </DeleteRecordingDialog>
    </div>
  )
}

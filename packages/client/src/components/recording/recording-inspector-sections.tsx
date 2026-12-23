import type { Recording } from '@server/schemas/recording.dto'
import { format } from 'date-fns'
import { ja } from 'date-fns/locale'
import { TriangleAlert, X } from 'lucide-react'
import type * as React from 'react'
import { useState } from 'react'
import { RetryEncodeButton } from '@/components/recording/encode-retry-dialog'
import { hasQualityWarning } from '@/components/recording/recording-badges'
import { formatBytes, formatDuration } from '@/components/recording/recording-list-items'
import { StatusChip, type StatusVariant } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { isActiveEncodeStatus, useCancelEncodeJob, useEncodeJobs } from '@/hooks/use-encode-jobs'
import { useRecordingTracks } from '@/hooks/use-recordings'
import { formatChannelLayout, languageLabel } from '@/lib/audio-track-utils'
import type { EncodeJob, EncodeJobStatus } from '@/types/encode-profile'

function Section({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className='flex flex-col gap-3 border-b border-border/70 py-5'>
      <div className='flex items-center justify-between gap-2'>
        <h2 className='text-subheadline font-bold text-foreground'>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  )
}

function formatTime(iso: string | null): string {
  return iso ? format(new Date(iso), 'yyyy-MM-dd HH:mm:ss', { locale: ja }) : '—'
}

function MetaItem({ label, mono, children }: { label: string; mono?: boolean; children: React.ReactNode }) {
  return (
    <div className='flex min-w-0 flex-col gap-0.5'>
      <dt className='text-caption text-muted-foreground'>{label}</dt>
      <dd className={`break-all text-footnote tabular-nums text-foreground ${mono ? 'font-mono' : ''}`}>{children}</dd>
    </div>
  )
}

/** Static metadata grid with an optional 16:9 thumbnail — no video player. */
export function MetadataSummarySection({ rec, channelName }: { rec: Recording; channelName?: string | undefined }) {
  const [failedThumb, setFailedThumb] = useState<string | null>(null)
  const thumb = rec.thumbnailUrl && rec.thumbnailUrl !== failedThumb ? rec.thumbnailUrl : null
  return (
    <Section title='メタデータ'>
      <div className='flex flex-col gap-5 sm:flex-row'>
        {thumb && (
          <img
            src={thumb}
            alt=''
            loading='lazy'
            decoding='async'
            onError={() => setFailedThumb(thumb)}
            className='aspect-video w-full rounded-lg bg-muted object-cover sm:w-64 sm:shrink-0'
          />
        )}
        <dl className='grid flex-1 grid-cols-2 gap-x-6 gap-y-3 lg:grid-cols-3'>
          <MetaItem label='チャンネル'>{channelName ?? rec.channelId}</MetaItem>
          <MetaItem label='録画開始'>{formatTime(rec.startedAt)}</MetaItem>
          <MetaItem label='録画終了'>{formatTime(rec.endedAt)}</MetaItem>
          <MetaItem label='長さ'>{rec.durationSec ? formatDuration(rec.durationSec) : '—'}</MetaItem>
          <MetaItem label='ファイルサイズ'>{rec.sizeBytes ? formatBytes(rec.sizeBytes) : '—'}</MetaItem>
          <MetaItem label='エンコード'>{rec.encodedProfileId ? '変換済' : '未変換'}</MetaItem>
          <MetaItem label='録画 ID' mono>
            {rec.id}
          </MetaItem>
          <MetaItem label='予約 ID' mono>
            {rec.scheduleId}
          </MetaItem>
          <MetaItem label='ファイルパス' mono>
            {rec.filePath ?? '—'}
          </MetaItem>
        </dl>
      </div>
    </Section>
  )
}

function Metric({ label, value, warn }: { label: string; value: React.ReactNode; warn?: boolean }) {
  return (
    <div className='flex flex-col gap-0.5 rounded-md px-3 py-2'>
      <span className='text-caption text-muted-foreground'>{label}</span>
      <span
        className={`text-title3 font-semibold tabular-nums ${warn ? 'text-amber-600 dark:text-amber-400' : 'text-foreground'}`}
      >
        {value}
      </span>
    </div>
  )
}

/** MPEG-TS packet diagnostics: drop / error / scramble counters and overall integrity. */
export function TsDiagnosticsSection({ rec }: { rec: Recording }) {
  const intact = !hasQualityWarning(rec)
  return (
    <Section title='TS 診断'>
      <div className='grid grid-cols-2 gap-1 sm:grid-cols-4'>
        <Metric label='Drop' value={rec.dropCount} warn={rec.dropCount > 0} />
        <Metric label='Error' value={rec.errorCount} warn={rec.errorCount > 0} />
        <Metric label='Scramble' value={rec.scrambleCount} warn={rec.scrambleCount > 0} />
        <Metric label='完全性' value={intact ? '良好' : rec.isPartial ? '一部欠損' : '要確認'} warn={!intact} />
      </div>
      {rec.warningReason && (
        <p className='flex items-start gap-1.5 text-footnote text-amber-600 dark:text-amber-400'>
          <TriangleAlert aria-hidden='true' className='mt-0.5 size-3.5 shrink-0' />
          {rec.warningReason}
        </p>
      )}
    </Section>
  )
}

/** `ffprobe` audio streams of the recording (read-only table). */
export function AudioTracksSection({ recordingId, enabled }: { recordingId: string; enabled: boolean }) {
  const { data, isPending } = useRecordingTracks(recordingId, enabled)
  const tracks = data?.tracks ?? []
  return (
    <Section title='音声トラック (ffprobe)'>
      {enabled && isPending ? (
        <Skeleton className='h-16 w-full' />
      ) : tracks.length === 0 ? (
        <p className='text-footnote text-muted-foreground'>音声トラック情報を取得できませんでした</p>
      ) : (
        <div className='overflow-x-auto'>
          <Table className='w-full min-w-[560px] text-left text-footnote'>
            <TableHeader>
              <TableRow className='border-b border-border/70 text-caption text-muted-foreground'>
                <TableHead className='h-auto whitespace-normal pl-0 text-muted-foreground py-2 pr-3 font-medium'>
                  #
                </TableHead>
                <TableHead className='h-auto whitespace-normal pl-0 text-muted-foreground py-2 pr-3 font-medium'>
                  Stream
                </TableHead>
                <TableHead className='h-auto whitespace-normal pl-0 text-muted-foreground py-2 pr-3 font-medium'>
                  コーデック
                </TableHead>
                <TableHead className='h-auto whitespace-normal pl-0 text-muted-foreground py-2 pr-3 font-medium'>
                  言語
                </TableHead>
                <TableHead className='h-auto whitespace-normal pl-0 text-muted-foreground py-2 pr-3 font-medium'>
                  チャンネル
                </TableHead>
                <TableHead className='h-auto whitespace-normal pl-0 text-muted-foreground py-2 font-medium'>
                  タイトル
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tracks.map((t) => (
                <TableRow key={t.streamIndex} className='border-b border-border/70 last:border-b-0 hover:bg-muted/40'>
                  <TableCell className='whitespace-normal pl-0 py-2 pr-3 tabular-nums'>{t.index + 1}</TableCell>
                  <TableCell className='whitespace-normal pl-0 py-2 pr-3 tabular-nums text-muted-foreground'>
                    {t.streamIndex}
                  </TableCell>
                  <TableCell className='whitespace-normal pl-0 py-2 pr-3 font-mono'>{t.codec}</TableCell>
                  <TableCell className='whitespace-normal pl-0 py-2 pr-3'>{languageLabel(t.language) ?? '—'}</TableCell>
                  <TableCell className='whitespace-normal pl-0 py-2 pr-3'>
                    {formatChannelLayout(t) ?? '—'}
                    {t.isDualMono && (
                      <StatusChip variant='info' size='sm' className='ml-2'>
                        デュアルモノ
                      </StatusChip>
                    )}
                  </TableCell>
                  <TableCell className='whitespace-normal pl-0 py-2 text-muted-foreground'>
                    {t.title?.trim() || '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Section>
  )
}

const JOB_STATUS: Record<EncodeJobStatus, { label: string; variant: StatusVariant }> = {
  pending: { label: '待機中', variant: 'sched' },
  running: { label: 'エンコード中', variant: 'info' },
  completed: { label: '完了', variant: 'ok' },
  failed: { label: '失敗', variant: 'err' },
  cancelled: { label: 'キャンセル', variant: 'muted' }
}

function savings(job: EncodeJob): string | null {
  if (job.originalSizeBytes === null || job.encodedSizeBytes === null) return null
  const pct = job.originalSizeBytes > 0 ? Math.round((1 - job.encodedSizeBytes / job.originalSizeBytes) * 100) : 0
  return `${formatBytes(job.originalSizeBytes)} → ${formatBytes(job.encodedSizeBytes)}${pct > 0 ? ` (−${pct}%)` : ''}`
}

function JobRow({ job, onPickProfile }: { job: EncodeJob; onPickProfile: () => void }) {
  const cancel = useCancelEncodeJob()
  const meta = JOB_STATUS[job.status]
  const active = isActiveEncodeStatus(job.status)
  const retryable = job.status === 'failed' || job.status === 'cancelled'
  const percent = Math.round(Math.min(100, Math.max(0, job.progress)))
  const saved = savings(job)

  return (
    <div className='flex items-center gap-3 border-b border-border/70 py-3 last:border-b-0'>
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        <div className='flex flex-wrap items-center gap-x-2 gap-y-1 text-footnote text-muted-foreground'>
          <StatusChip variant={meta.variant} dot={job.status === 'running'} size='sm'>
            {meta.label}
          </StatusChip>
          <span className='text-foreground'>{job.profileName ?? '既定プロファイル'}</span>
          <span className='tabular-nums'>{formatTime(job.completedAt ?? job.startedAt ?? job.createdAt)}</span>
          {saved && <span className='tabular-nums'>{saved}</span>}
          {job.deleteOriginal && <span className='text-amber-600 dark:text-amber-400'>元ファイル削除</span>}
        </div>
        {active && (
          <div className='flex items-center gap-2'>
            <div
              role='progressbar'
              aria-label='エンコード進捗'
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className='h-[3px] flex-1 overflow-hidden rounded-full bg-muted'
            >
              <div className='h-full rounded-full bg-primary transition-[width]' style={{ width: `${percent}%` }} />
            </div>
            <span className='w-9 text-right text-caption tabular-nums text-muted-foreground'>{percent}%</span>
          </div>
        )}
        {job.status === 'failed' && job.errorReason && (
          <p className='line-clamp-2 text-caption text-destructive' title={job.errorReason}>
            {job.errorReason}
          </p>
        )}
      </div>
      {active && (
        <Button
          variant='ghost'
          size='sm'
          className='h-7 gap-1 px-2 text-caption font-semibold text-muted-foreground hover:text-destructive'
          disabled={cancel.isPending}
          onClick={() => cancel.mutate(job.id)}
        >
          <X className='size-3.5' />
          キャンセル
        </Button>
      )}
      {retryable && <RetryEncodeButton job={job} onPickProfile={onPickProfile} />}
    </div>
  )
}

/** Encode job history for this recording with live progress, cancel and retry. */
export function RecordingEncodeJobsSection({
  recordingId,
  onPickProfile
}: {
  recordingId: string
  /** Fallback when a failed job has no profile to re-queue with. */
  onPickProfile: () => void
}) {
  const { data, isPending } = useEncodeJobs({ recordingId, limit: 50 })
  const jobs = [...(data?.jobs ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return (
    <Section title='エンコードジョブ'>
      {isPending ? (
        <Skeleton className='h-12 w-full' />
      ) : jobs.length === 0 ? (
        <p className='text-footnote text-muted-foreground'>この録画のエンコードジョブはありません</p>
      ) : (
        <div>
          {jobs.map((j) => (
            <JobRow key={j.id} job={j} onPickProfile={onPickProfile} />
          ))}
        </div>
      )}
    </Section>
  )
}

import type { Recording } from '@server/schemas/recording.dto'
import { createFileRoute } from '@tanstack/react-router'
import { CalendarPlus, Search, TriangleAlert } from 'lucide-react'
import { useMemo, useState } from 'react'
import { EncodeTriggerDialog } from '@/components/recording/encode-trigger-dialog'
import { hasQualityWarning } from '@/components/recording/recording-badges'
import { FailedRecordingRow, formatBytes, RecordingAdminRow } from '@/components/recording/recording-list-items'
import { RecordingsReserveAction } from '@/components/recording/recordings-reserve-action'
import { SegmentedFilter } from '@/components/shared/segmented-filter'
import { PageHeader } from '@/components/shell/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { useChannels } from '@/hooks/use-channels'
import { useRecordingEvents, useRecordings } from '@/hooks/use-recordings'

export const Route = createFileRoute('/recordings/completed')({
  component: CompletedPage
})

type ListFilter = 'all' | 'completed' | 'warning' | 'failed'

const EMPTY_MESSAGES: Record<ListFilter, string> = {
  all: '録画済みの番組はまだありません',
  completed: '完了した録画はありません',
  warning: '警告のある録画はありません',
  failed: '失敗した録画はありません'
}

const FILTER_MATCH: Record<ListFilter, (r: Recording) => boolean> = {
  all: () => true,
  completed: (r) => r.status === 'completed',
  warning: (r) => r.status === 'completed' && hasQualityWarning(r),
  failed: (r) => r.status === 'failed'
}

function matchesQuery(rec: Recording, channelName: string | undefined, query: string): boolean {
  if (!query) return true
  const q = query.toLowerCase()
  return rec.title.toLowerCase().includes(q) || (channelName ?? rec.channelId).toLowerCase().includes(q)
}

function CompletedPage() {
  const [formOpen, setFormOpen] = useState(false)
  const [filter, setFilter] = useState<ListFilter>('all')
  const [query, setQuery] = useState('')
  const [encodeTarget, setEncodeTarget] = useState<Recording | null>(null)
  const { data, isPending, isError } = useRecordings()
  const { data: channelsData } = useChannels()

  useRecordingEvents()

  const channelNames = useMemo(() => {
    const m = new Map<string, string>()
    for (const c of channelsData?.channels ?? []) m.set(c.id, c.name)
    return m
  }, [channelsData])

  // Finished recordings only (in-progress ones live under 録画予約), newest first.
  const finished = useMemo(
    () =>
      (data?.recordings ?? [])
        .filter((r) => r.status !== 'recording')
        .sort((a, b) => new Date(b.endedAt ?? b.startedAt).getTime() - new Date(a.endedAt ?? a.startedAt).getTime()),
    [data]
  )
  const items = useMemo(
    () =>
      finished.filter((r) => FILTER_MATCH[filter](r) && matchesQuery(r, channelNames.get(r.channelId), query.trim())),
    [finished, filter, query, channelNames]
  )

  const totalBytes = finished.reduce((sum, r) => sum + (r.sizeBytes ?? 0), 0)
  const tabs = [
    { value: 'all' as const, label: `すべて ${finished.length}` },
    { value: 'completed' as const, label: `完了 ${finished.filter(FILTER_MATCH.completed).length}` },
    { value: 'warning' as const, label: `警告あり ${finished.filter(FILTER_MATCH.warning).length}` },
    { value: 'failed' as const, label: `失敗 ${finished.filter(FILTER_MATCH.failed).length}` }
  ]

  const header = (
    <PageHeader ariaLabel='録画一覧ヘッダー' className='items-stretch gap-4 border-b border-border pr-4'>
      <div className='flex h-full w-[480px] max-w-full self-stretch'>
        <SegmentedFilter ariaLabel='録画フィルタ' tabs={tabs} value={filter} onChange={setFilter} />
      </div>
      <div className='flex-1' />
      {!isPending && !isError && (
        <span className='hidden shrink-0 self-center text-body text-muted-foreground sm:inline'>
          合計 <span className='font-semibold tabular-nums text-foreground'>{formatBytes(totalBytes)}</span>
        </span>
      )}
      <Button
        size='sm'
        className='hidden h-8 shrink-0 gap-1.5 self-center px-3 text-footnote sm:inline-flex'
        onClick={() => setFormOpen(true)}
      >
        <CalendarPlus className='size-4' />
        新規予約
      </Button>
    </PageHeader>
  )

  if (isPending) {
    return (
      <>
        {header}
        <div className='flex flex-col gap-1 p-4'>
          {Array.from({ length: 8 }).map((_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: stable skeleton
            <Skeleton key={i} className='h-14 w-full rounded' />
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
            <AlertDescription>録画データを読み込めませんでした。再度お試しください。</AlertDescription>
          </Alert>
        </div>
      </>
    )
  }

  return (
    <>
      {header}
      <div className='mx-auto w-full max-w-[1360px] flex-1 pb-16'>
        <div className='relative px-4 py-3 sm:px-6'>
          <Search
            aria-hidden='true'
            className='pointer-events-none absolute top-1/2 left-7 size-4 -translate-y-1/2 text-muted-foreground sm:left-9'
          />
          <Input
            type='search'
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder='タイトル・チャンネルで検索'
            aria-label='録画を検索'
            className='h-9 pl-9 text-footnote'
          />
        </div>
        {items.length === 0 ? (
          <div className='px-4 py-12 sm:px-6'>
            <p className='text-subheadline font-semibold text-muted-foreground'>
              {query.trim() ? '一致する録画がありません' : EMPTY_MESSAGES[filter]}
            </p>
          </div>
        ) : (
          <div className='border-t border-border/70'>
            {items.map((r) =>
              r.status === 'failed' ? (
                <FailedRecordingRow key={r.id} rec={r} channelName={channelNames.get(r.channelId)} />
              ) : (
                <RecordingAdminRow
                  key={r.id}
                  rec={r}
                  channelName={channelNames.get(r.channelId)}
                  onEncode={setEncodeTarget}
                />
              )
            )}
          </div>
        )}
      </div>

      <EncodeTriggerDialog recording={encodeTarget} onOpenChange={(open) => !open && setEncodeTarget(null)} />
      <RecordingsReserveAction open={formOpen} onOpenChange={setFormOpen} />
    </>
  )
}

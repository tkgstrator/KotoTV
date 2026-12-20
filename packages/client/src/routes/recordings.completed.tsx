import type { Recording } from '@server/schemas/recording.dto'
import { createFileRoute } from '@tanstack/react-router'
import { TriangleAlert } from 'lucide-react'
import { useMemo, useState } from 'react'
import { ContinueWatchingSection } from '@/components/recording/continue-watching-section'
import { EncodeTriggerDialog } from '@/components/recording/encode-trigger-dialog'
import { isInProgress, isWatched, matchesWatchFilter, type WatchFilter } from '@/components/recording/recording-badges'
import { DoneCard } from '@/components/recording/recording-list-items'
import { RecordingsReserveAction } from '@/components/recording/recordings-reserve-action'
import { SegmentedFilter } from '@/components/shared/segmented-filter'
import { PageHeader } from '@/components/shell/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { useChannels } from '@/hooks/use-channels'
import { useRecordingEvents, useRecordings } from '@/hooks/use-recordings'

export const Route = createFileRoute('/recordings/completed')({
  component: CompletedPage
})

const EMPTY_MESSAGES: Record<WatchFilter, string> = {
  all: '録画済みの番組はまだありません',
  in_progress: '視聴途中の録画はありません',
  watched: '視聴済みの録画はありません'
}

function CompletedPage() {
  const [formOpen, setFormOpen] = useState(false)
  const [filter, setFilter] = useState<WatchFilter>('all')
  const [encodeTarget, setEncodeTarget] = useState<Recording | null>(null)
  const { data, isPending, isError } = useRecordings()
  const { data: channelsData } = useChannels()

  useRecordingEvents()

  const channelNames = useMemo(() => {
    const m = new Map<string, string>()
    for (const c of channelsData?.channels ?? []) m.set(c.id, c.name)
    return m
  }, [channelsData])

  const completed = useMemo(
    () =>
      (data?.recordings ?? [])
        .filter((r) => r.status === 'completed')
        .sort((a, b) => new Date(b.endedAt ?? 0).getTime() - new Date(a.endedAt ?? 0).getTime()),
    [data]
  )
  const items = useMemo(() => completed.filter((r) => matchesWatchFilter(r, filter)), [completed, filter])

  const totalSizeGB = completed.reduce((sum, r) => sum + (r.sizeBytes ?? 0), 0) / (1024 * 1024 * 1024)
  const tabs = [
    { value: 'all' as const, label: `すべて ${completed.length}` },
    { value: 'in_progress' as const, label: `視聴中 ${completed.filter(isInProgress).length}` },
    { value: 'watched' as const, label: `視聴済 ${completed.filter(isWatched).length}` }
  ]

  const header = (
    <PageHeader ariaLabel='録画済みヘッダー' className='items-stretch gap-4 pr-4'>
      <div className='flex h-full w-[360px] max-w-full self-stretch'>
        <SegmentedFilter ariaLabel='視聴状態' tabs={tabs} value={filter} onChange={setFilter} />
      </div>
      <div className='flex-1' />
      {!isPending && !isError && (
        <span className='hidden shrink-0 self-center text-body text-muted-foreground sm:inline'>
          合計 <span className='font-semibold tabular-nums text-foreground'>{totalSizeGB.toFixed(1)} GB</span>
        </span>
      )}
    </PageHeader>
  )

  if (isPending) {
    return (
      <>
        {header}
        <div className='grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-x-4 gap-y-8 p-4'>
          {Array.from({ length: 8 }).map((_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: stable skeleton
            <div key={i} className='flex flex-col gap-2'>
              <Skeleton className='aspect-video w-full rounded-xl' />
              <Skeleton className='h-4 w-5/6' />
              <Skeleton className='h-3 w-2/3' />
            </div>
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
      <div className='flex-1 overflow-y-auto pb-16'>
        {filter === 'all' && <ContinueWatchingSection channelNames={channelNames} />}
        {items.length === 0 ? (
          <div className='px-4 py-12'>
            <p className='text-subheadline font-semibold text-muted-foreground'>{EMPTY_MESSAGES[filter]}</p>
          </div>
        ) : (
          /* YouTube-style responsive grid: ~260px min card, gap tuned so
             the rows breathe like the YT home feed. */
          <div className='grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-x-4 gap-y-8 px-4 py-4'>
            {items.map((r) => (
              <DoneCard
                key={r.id}
                rec={r}
                channelName={channelNames.get(r.channelId) ?? r.channelId}
                onEncode={setEncodeTarget}
              />
            ))}
          </div>
        )}
      </div>

      <EncodeTriggerDialog recording={encodeTarget} onOpenChange={(open) => !open && setEncodeTarget(null)} />
      <RecordingsReserveAction open={formOpen} onOpenChange={setFormOpen} />
    </>
  )
}

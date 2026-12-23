import type { Recording, RecordingSchedule } from '@server/schemas/recording.dto'
import { createFileRoute } from '@tanstack/react-router'
import { format } from 'date-fns'
import { ja } from 'date-fns/locale'
import { CalendarPlus, TriangleAlert } from 'lucide-react'
import { useMemo, useState } from 'react'
import { RecordingRow, ScheduleRow } from '@/components/recording/recording-list-items'
import { RecordingsReserveAction } from '@/components/recording/recordings-reserve-action'
import { SegmentedFilter } from '@/components/shared/segmented-filter'
import { PageHeader } from '@/components/shell/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useChannels } from '@/hooks/use-channels'
import { useNow } from '@/hooks/use-now'
import { useRecordingRules } from '@/hooks/use-recording-rules'
import { useRecordingEvents, useRecordings } from '@/hooks/use-recordings'

export const Route = createFileRoute('/recordings/reservations')({
  component: ReservationsPage
})

const ACTIVE_TICK_MS = 10_000

type ReservationFilter = 'all' | 'recording' | 'scheduled' | 'failed'

const EMPTY_MESSAGES: Record<ReservationFilter, string> = {
  all: '録画中・予約中の番組はありません',
  recording: '録画中の番組はありません',
  scheduled: '予約はまだありません',
  failed: '失敗・競合した予約はありません'
}

function isFailedSchedule(s: RecordingSchedule): boolean {
  return s.status === 'failed'
}

function groupByDay(items: RecordingSchedule[]): { day: string; items: RecordingSchedule[] }[] {
  const groups = new Map<string, RecordingSchedule[]>()
  for (const s of items) {
    const key = format(new Date(s.startAt), 'yyyy-MM-dd')
    const bucket = groups.get(key)
    if (bucket) bucket.push(s)
    else groups.set(key, [s])
  }
  return Array.from(groups.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, list]) => ({
      day,
      items: list.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime())
    }))
}

function SectionHeader({ title, count }: { title: string; count: number }) {
  return (
    <header className='flex items-baseline gap-2 px-4 pt-5 pb-2 sm:px-6'>
      <h2 className='text-subheadline font-bold text-foreground'>{title}</h2>
      <span className='text-footnote tabular-nums text-muted-foreground'>· {count} 件</span>
    </header>
  )
}

function ReservationsPage() {
  const [formOpen, setFormOpen] = useState(false)
  const [filter, setFilter] = useState<ReservationFilter>('all')
  const { data, isPending, isError } = useRecordings()
  const { data: rulesData } = useRecordingRules()
  const { data: channelsData } = useChannels()

  useRecordingEvents()

  const ruleNameMap = useMemo(() => new Map((rulesData?.rules ?? []).map((r) => [r.id, r.name])), [rulesData])
  const channelNames = useMemo(() => new Map((channelsData?.channels ?? []).map((c) => [c.id, c.name])), [channelsData])

  const active = useMemo<Recording[]>(() => (data?.recordings ?? []).filter((r) => r.status === 'recording'), [data])
  const scheduleById = useMemo(() => new Map((data?.schedules ?? []).map((s) => [s.id, s])), [data])
  // Re-render every 10s while a recording is in progress so elapsed time and the progress bar stay live.
  const now = useNow(ACTIVE_TICK_MS, active.length > 0)
  const scheduled = useMemo(() => (data?.schedules ?? []).filter((s) => s.status === 'pending'), [data])
  const failed = useMemo(
    () =>
      (data?.schedules ?? [])
        .filter(isFailedSchedule)
        .sort((a, b) => new Date(b.startAt).getTime() - new Date(a.startAt).getTime()),
    [data]
  )

  const tabs = [
    { value: 'all' as const, label: `すべて ${active.length + scheduled.length + failed.length}` },
    { value: 'recording' as const, label: `録画中 ${active.length}` },
    { value: 'scheduled' as const, label: `予約 ${scheduled.length}` },
    { value: 'failed' as const, label: `失敗・競合 ${failed.length}` }
  ]

  const header = (
    <PageHeader ariaLabel='録画予約ヘッダー' className='items-stretch gap-4 border-b border-border pr-4'>
      <div className='flex h-full w-[480px] max-w-full self-stretch'>
        <SegmentedFilter ariaLabel='予約フィルタ' tabs={tabs} value={filter} onChange={setFilter} />
      </div>
      <div className='flex-1' />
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
          {Array.from({ length: 5 }).map((_, i) => (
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
            <AlertDescription>録画予約を読み込めませんでした。再度お試しください。</AlertDescription>
          </Alert>
        </div>
      </>
    )
  }

  const showActive = (filter === 'all' || filter === 'recording') && active.length > 0
  const showScheduled = (filter === 'all' || filter === 'scheduled') && scheduled.length > 0
  const showFailed = (filter === 'all' || filter === 'failed') && failed.length > 0
  const groups = showScheduled ? groupByDay(scheduled) : []

  return (
    <>
      {header}
      <div className='mx-auto w-full max-w-[1360px] flex-1 pb-16'>
        {!showActive && !showScheduled && !showFailed ? (
          <div className='flex flex-col items-start gap-3 px-4 py-12 sm:px-6'>
            <p className='text-subheadline font-semibold text-muted-foreground'>{EMPTY_MESSAGES[filter]}</p>
            <Button
              variant='outline'
              size='sm'
              className='h-8 gap-1.5 px-3 text-footnote'
              onClick={() => setFormOpen(true)}
            >
              <CalendarPlus className='size-4' />
              新規予約
            </Button>
          </div>
        ) : (
          <>
            {showActive && (
              <section aria-label='録画中'>
                <SectionHeader title='録画中' count={active.length} />
                <div className='border-t border-border/70'>
                  {active.map((r) => (
                    <RecordingRow
                      key={r.id}
                      rec={r}
                      schedule={scheduleById.get(r.scheduleId)}
                      now={now}
                      channelName={channelNames.get(r.channelId)}
                    />
                  ))}
                </div>
              </section>
            )}
            {groups.map(({ day, items }) => (
              <section key={day} aria-label={day}>
                <SectionHeader title={format(new Date(day), 'M月d日(E)', { locale: ja })} count={items.length} />
                <div className='border-t border-border/70'>
                  {items.map((s) => (
                    <ScheduleRow
                      key={s.id}
                      schedule={s}
                      ruleNameMap={ruleNameMap}
                      channelName={channelNames.get(s.channelId)}
                    />
                  ))}
                </div>
              </section>
            ))}
            {showFailed && (
              <section aria-label='失敗・競合'>
                <SectionHeader title='失敗・競合' count={failed.length} />
                <div className='border-t border-border/70'>
                  {failed.map((s) => (
                    <ScheduleRow
                      key={s.id}
                      schedule={s}
                      ruleNameMap={ruleNameMap}
                      channelName={channelNames.get(s.channelId)}
                    />
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>

      <RecordingsReserveAction open={formOpen} onOpenChange={setFormOpen} />
    </>
  )
}

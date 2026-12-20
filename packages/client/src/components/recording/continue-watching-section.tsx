import type { RecordingHistoryItem } from '@server/schemas/recording.dto'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { WatchProgressBar } from '@/components/recording/recording-badges'
import { playbackProgressRatio, resumableHistoryItems, usePlaybackHistory } from '@/hooks/use-recording-playback'

const MAX_ITEMS = 12

function remainingLabel(item: RecordingHistoryItem): string | null {
  const total = item.playback.durationSec ?? item.recording.durationSec
  if (!total || total <= 0) return null
  const remainingMin = Math.max(0, Math.round((total - item.playback.positionSec) / 60))
  if (remainingMin < 60) return `残り ${remainingMin} 分`
  const h = Math.floor(remainingMin / 60)
  const m = remainingMin % 60
  return m > 0 ? `残り ${h} 時間 ${m} 分` : `残り ${h} 時間`
}

function ContinueCard({ item, channelName }: { item: RecordingHistoryItem; channelName?: string | undefined }) {
  const rec = item.recording
  const [failedThumbUrl, setFailedThumbUrl] = useState<string | null>(null)
  const thumbUrl = rec.thumbnailUrl && rec.thumbnailUrl !== failedThumbUrl ? rec.thumbnailUrl : null
  const ratio = playbackProgressRatio(item.playback, rec.durationSec)
  const remaining = remainingLabel(item)

  return (
    <li className='w-[220px] shrink-0'>
      <Link
        to='/recordings/$id'
        params={{ id: rec.id }}
        className='group flex flex-col gap-1.5 focus-visible:outline-none'
        aria-label={`${rec.title} の続きを見る`}
      >
        <div className='relative aspect-video w-full overflow-hidden rounded-lg bg-muted group-focus-visible:ring-2 group-focus-visible:ring-ring'>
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
          {rec.status === 'recording' && (
            <span className='absolute left-1.5 top-1.5 rounded-md bg-destructive/90 px-1.5 py-0.5 text-caption2 font-semibold text-destructive-foreground'>
              録画中
            </span>
          )}
          <WatchProgressBar ratio={ratio} />
        </div>
        <div className='flex flex-col gap-0.5 px-0.5'>
          <p className='line-clamp-2 text-footnote font-semibold leading-[1.3] text-foreground'>{rec.title}</p>
          <p className='truncate text-caption text-muted-foreground'>
            {channelName ?? rec.channelId}
            {remaining && ` · ${remaining}`}
          </p>
        </div>
      </Link>
    </li>
  )
}

/** "続きを見る" strip backed by `GET /api/recordings/history?filter=in_progress`. Hidden when empty. */
export function ContinueWatchingSection({ channelNames }: { channelNames?: ReadonlyMap<string, string> }) {
  const { data } = usePlaybackHistory('in_progress', MAX_ITEMS)
  const items = resumableHistoryItems(data?.items ?? [])
  if (items.length === 0) return null

  return (
    <section aria-label='続きを見る' className='pt-4'>
      <div className='flex items-center gap-3 px-4 pb-2'>
        <h2 className='shrink-0 text-footnote font-bold uppercase tracking-[0.12em] text-muted-foreground'>
          続きを見る
        </h2>
        <div className='h-px flex-1 bg-border' />
      </div>
      <ul className='flex gap-3 overflow-x-auto px-4 pb-2 [scrollbar-width:thin]'>
        {items.map((item) => (
          <ContinueCard key={item.recording.id} item={item} channelName={channelNames?.get(item.recording.channelId)} />
        ))}
      </ul>
    </section>
  )
}

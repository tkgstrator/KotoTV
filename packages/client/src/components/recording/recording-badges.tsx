import type { Recording } from '@server/schemas/recording.dto'
import { TriangleAlert } from 'lucide-react'
import { playbackProgressRatio } from '@/hooks/use-recording-playback'
import { cn } from '@/lib/utils'

export type WatchFilter = 'all' | 'in_progress' | 'watched'

type QualityFields = Pick<Recording, 'dropCount' | 'errorCount' | 'scrambleCount' | 'isPartial' | 'warningReason'>

export function hasQualityWarning(rec: QualityFields): boolean {
  return rec.dropCount > 0 || rec.errorCount > 0 || rec.isPartial || rec.warningReason !== null
}

/** Short caption: partial recordings win over packet counters, which win over a free-form reason. */
export function qualityCaption(rec: QualityFields): string | null {
  if (rec.isPartial) return '一部欠損'
  if (rec.dropCount > 0) return `Drop ${rec.dropCount}`
  if (rec.errorCount > 0) return `Error ${rec.errorCount}`
  if (rec.scrambleCount > 0) return `Scramble ${rec.scrambleCount}`
  if (rec.warningReason) return '警告'
  return null
}

export function qualityDetail(rec: QualityFields): string {
  const counts = `ドロップ: ${rec.dropCount} / エラー: ${rec.errorCount} / スクランブル: ${rec.scrambleCount}`
  return rec.warningReason ? `${counts}\n${rec.warningReason}` : counts
}

/** Restrained inline amber indicator — an icon and a muted caption, no borders or stripes. */
export function QualityNote({ rec, className }: { rec: QualityFields; className?: string }) {
  const caption = qualityCaption(rec)
  if (!caption) return null
  return (
    <span
      title={qualityDetail(rec)}
      className={cn('inline-flex shrink-0 items-center gap-1 text-amber-600/90 dark:text-amber-400/90', className)}
    >
      <TriangleAlert aria-hidden='true' className='size-3' />
      <span className='sr-only'>録画品質の警告: </span>
      {caption}
    </span>
  )
}

export function watchRatio(rec: Pick<Recording, 'playback' | 'durationSec'>): number | null {
  return playbackProgressRatio(rec.playback, rec.durationSec)
}

export function isWatched(rec: Pick<Recording, 'playback'>): boolean {
  return rec.playback?.completed === true
}

export function isInProgress(rec: Pick<Recording, 'playback' | 'durationSec'>): boolean {
  if (!rec.playback || rec.playback.completed) return false
  return rec.playback.positionSec >= 1
}

export function matchesWatchFilter(rec: Pick<Recording, 'playback' | 'durationSec'>, filter: WatchFilter): boolean {
  if (filter === 'watched') return isWatched(rec)
  if (filter === 'in_progress') return isInProgress(rec)
  return true
}

/** Flush 3px resume bar along the bottom edge of a thumbnail. */
export function WatchProgressBar({ ratio, className }: { ratio: number | null; className?: string }) {
  if (ratio === null || ratio <= 0) return null
  return (
    <div
      role='progressbar'
      aria-label='視聴位置'
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(ratio * 100)}
      className={cn('absolute inset-x-0 bottom-0 h-[3px] bg-foreground/25', className)}
    >
      <div className='h-full bg-primary' style={{ width: `${Math.round(ratio * 100)}%` }} />
    </div>
  )
}

/** Muted "視聴済" label for fully watched recordings. */
export function WatchedBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'rounded-md bg-foreground/70 px-1.5 py-0.5 text-caption2 font-semibold text-background backdrop-blur-sm',
        className
      )}
    >
      視聴済
    </span>
  )
}

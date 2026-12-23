import type { Recording } from '@server/schemas/recording.dto'
import { TriangleAlert } from 'lucide-react'
import { cn } from '@/lib/utils'

export type QualityFields = Pick<
  Recording,
  'dropCount' | 'errorCount' | 'scrambleCount' | 'isPartial' | 'warningReason'
>

export function hasQualityWarning(rec: QualityFields): boolean {
  return rec.dropCount > 0 || rec.errorCount > 0 || rec.scrambleCount > 0 || rec.isPartial || Boolean(rec.warningReason)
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

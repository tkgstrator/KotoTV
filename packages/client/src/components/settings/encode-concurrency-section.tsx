import { toast } from 'sonner'
import { SectHead } from '@/components/settings/settings-shared'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { useEncodeSettings, useUpdateEncodeSettings } from '@/hooks/use-encode-settings'
import { cn } from '@/lib/utils'

export function EncodeConcurrencySection() {
  const { data, isPending, isError } = useEncodeSettings()
  const updateMutation = useUpdateEncodeSettings()

  async function handleChange(value: string) {
    const next = Number.parseInt(value, 10)
    if (!data || !Number.isInteger(next) || next === data.concurrency) return
    try {
      await updateMutation.mutateAsync(next)
      toast.success(`同時エンコード数を ${next} 件に変更しました`)
    } catch (err) {
      toast.error(`変更失敗: ${err instanceof Error ? err.message : 'unknown'}`)
    }
  }

  const options = data ? Array.from({ length: data.max - data.min + 1 }, (_, i) => data.min + i) : []

  return (
    <section>
      <SectHead
        action={
          isPending ? (
            <Skeleton className='h-8 w-[124px]' />
          ) : data ? (
            <Select
              value={String(data.concurrency)}
              onValueChange={(v) => void handleChange(v)}
              disabled={updateMutation.isPending}
            >
              <SelectTrigger size='sm' aria-label='同時エンコード数' className='w-[124px]'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align='end'>
                {options.map((n) => (
                  <SelectItem key={n} value={String(n)}>
                    {n} 件
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null
        }
      >
        同時エンコード数
      </SectHead>

      {isError && (
        <div className='inline-block rounded-sm border border-destructive/30 bg-destructive/8 px-3.5 py-2.5 text-footnote text-destructive'>
          エンコード設定を取得できません
        </div>
      )}

      {data && (
        <div className='flex flex-wrap items-center gap-x-3 gap-y-1.5 text-footnote'>
          <span
            aria-hidden
            className={cn('size-2 rounded-full', data.runningCount > 0 ? 'bg-primary' : 'bg-muted-foreground/40')}
          />
          <Badge variant={data.runningCount > 0 ? 'default' : 'secondary'} className='tabular-nums'>
            現在 {data.runningCount} 件実行中
          </Badge>
          {data.runningCount > data.concurrency && <Badge variant='warning'>完了後に新しい上限を適用</Badge>}
          <span className='tabular-nums text-muted-foreground'>既定 {data.envDefault} 件</span>
        </div>
      )}

      <p className='mt-2 mb-4 text-footnote text-muted-foreground'>
        CPU エンコードは 1 件、NVENC / QSV / AMF は 2〜4
        件が目安です。上限を下げても実行中のジョブは完了まで継続し、完了後に新しい上限が適用されます。
      </p>
    </section>
  )
}

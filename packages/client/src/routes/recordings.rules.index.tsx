import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { RecordingPageHeader } from '@/components/recording/recording-page-header'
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
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useCanManageServer } from '@/hooks/use-auth'
import { useDeleteRecordingRule, useRecordingRules, useUpdateRecordingRule } from '@/hooks/use-recording-rules'
import { DOW_LABELS, minutesToHHMM } from '@/lib/recording-rules'
import { cn } from '@/lib/utils'
import type { RecordingRule } from '@/types/recording-rule'

export const Route = createFileRoute('/recordings/rules/')({
  component: RecordingRulesPage
})

function EnabledToggle({ rule, disabled }: { rule: RecordingRule; disabled?: boolean }) {
  const update = useUpdateRecordingRule()
  return (
    <Switch
      checked={rule.enabled}
      onCheckedChange={(v) => {
        update.mutate(
          { id: rule.id, data: { enabled: v } },
          { onError: (err) => toast.error(`更新失敗: ${err.message}`) }
        )
      }}
      aria-label={rule.enabled ? '無効にする' : '有効にする'}
      disabled={disabled || update.isPending}
    />
  )
}

function DeleteRuleButton({ rule }: { rule: RecordingRule }) {
  const { mutate, isPending } = useDeleteRecordingRule()
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant='ghost'
          size='icon'
          className='size-9 text-destructive hover:bg-destructive/10 hover:text-destructive'
          disabled={isPending}
          aria-label='ルール削除'
        >
          <Trash2 className='size-4' />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>ルールを削除しますか？</AlertDialogTitle>
          <AlertDialogDescription>「{rule.name}」を削除します。この操作は元に戻せません。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className='text-footnote'>キャンセル</AlertDialogCancel>
          <AlertDialogAction
            variant='destructive'
            className='text-footnote'
            onClick={() => mutate(rule.id, { onSuccess: () => toast.success('ルールを削除しました') })}
          >
            削除
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function RuleRow({ rule, canEdit }: { rule: RecordingRule; canEdit: boolean }) {
  const navigate = useNavigate()

  const dowLabel = rule.dayOfWeek.length === 7 ? '毎日' : rule.dayOfWeek.map((d) => DOW_LABELS[d]).join('')

  const timeLabel =
    rule.timeStartMinutes != null && rule.timeEndMinutes != null
      ? `${minutesToHHMM(rule.timeStartMinutes)}〜${minutesToHHMM(rule.timeEndMinutes)}`
      : '終日'

  const keywordSummary = rule.keyword
    ? `${rule.keyword} (${rule.keywordMode === 'regex' ? '正規表現' : '部分一致'})`
    : '—'

  return (
    <div
      className={cn(
        'group items-center gap-3 border-b border-border/70 px-4 py-2.5 transition-colors hover:bg-muted/40',
        // Mobile: toggle + name column + actions stack as a 3-col flex.
        // Desktop: share the exact grid template with the column header
        // below so every field lines up perfectly regardless of content.
        'flex',
        'sm:grid sm:grid-cols-[40px_minmax(0,1fr)_120px_140px_48px_88px]'
      )}
    >
      {/* enabled — stop propagation so toggle doesn't trigger row nav */}
      <div className='flex items-center'>
        <EnabledToggle rule={rule} disabled={!canEdit} />
      </div>

      {/* name + keyword — clickable area */}
      <button
        type='button'
        className='flex min-w-0 flex-1 flex-col gap-0.5 text-left disabled:cursor-default sm:flex-initial'
        disabled={!canEdit}
        onClick={() => canEdit && navigate({ to: '/recordings/rules/$id', params: { id: rule.id } })}
        aria-label={`ルール「${rule.name}」を編集`}
      >
        <span className='truncate text-body font-semibold text-foreground'>{rule.name}</span>
        <span className='truncate text-footnote text-muted-foreground'>{keywordSummary}</span>
      </button>

      {/* channels */}
      <div className='hidden min-w-0 sm:block'>
        <span className='truncate text-footnote tabular-nums text-muted-foreground'>
          {rule.channelIds.length === 0 ? '全チャンネル' : `${rule.channelIds.length} 局`}
        </span>
      </div>

      {/* day+time */}
      <div className='hidden min-w-0 flex-col gap-0.5 sm:flex'>
        <span className='truncate text-footnote text-muted-foreground'>{dowLabel}</span>
        <span className='truncate text-footnote text-muted-foreground'>{timeLabel}</span>
      </div>

      {/* priority */}
      <div className='hidden text-right sm:block'>
        <span className='text-footnote tabular-nums text-muted-foreground'>{rule.priority}</span>
      </div>

      {/* actions */}
      <div className='flex items-center justify-end gap-1'>
        {canEdit && (
          <>
            <Link to='/recordings/rules/$id' params={{ id: rule.id }}>
              <Button
                variant='ghost'
                size='icon'
                className='size-9 text-muted-foreground hover:text-foreground'
                aria-label='編集'
              >
                <Pencil className='size-4' />
              </Button>
            </Link>
            <DeleteRuleButton rule={rule} />
          </>
        )}
      </div>
    </div>
  )
}

function RecordingRulesPage() {
  const canManageServer = useCanManageServer()
  const { data, isPending, isError } = useRecordingRules()
  const rules = data?.rules ?? []

  return (
    <>
      <RecordingPageHeader
        ariaLabel='録画ルールヘッダー'
        action={
          canManageServer ? (
            <Link to='/recordings/rules/new'>
              <Button size='sm' className='h-8 gap-1.5 px-3 text-footnote'>
                <Plus className='size-4' />
                新規ルール
              </Button>
            </Link>
          ) : undefined
        }
      />

      {/* Column headers (desktop) — same grid template as RuleRow so the
          field positions always line up. */}
      <div className='hidden items-center gap-3 border-b border-border bg-muted/30 px-4 py-2 sm:grid sm:grid-cols-[40px_minmax(0,1fr)_120px_140px_48px_88px]'>
        <div />
        <div className='text-footnote font-semibold text-muted-foreground'>名前 / キーワード</div>
        <div className='text-footnote font-semibold text-muted-foreground'>対象</div>
        <div className='text-footnote font-semibold text-muted-foreground'>スケジュール</div>
        <div className='text-right text-footnote font-semibold text-muted-foreground'>優先度</div>
        <div />
      </div>

      {isPending && (
        <div className='flex flex-col gap-2 p-4'>
          {Array.from({ length: 4 }).map((_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: stable skeleton
            <Skeleton key={i} className='h-12 w-full rounded' />
          ))}
        </div>
      )}

      {isError && (
        <div className='px-4 py-12'>
          <div className='inline-block rounded-md border border-destructive/30 bg-destructive/8 px-3.5 py-2.5 text-footnote text-destructive'>
            ルール一覧の取得に失敗しました
          </div>
        </div>
      )}

      {!isPending && !isError && rules.length === 0 && (
        <div className='flex flex-col items-center gap-3 px-4 py-16 text-center'>
          <p className='text-body text-muted-foreground'>録画ルールはまだ登録されていません</p>
          {canManageServer && (
            <Link to='/recordings/rules/new'>
              <Button variant='outline' size='sm' className='h-8 gap-1.5 px-3 text-footnote'>
                <Plus className='size-4' />
                最初のルールを作成
              </Button>
            </Link>
          )}
        </div>
      )}

      {!isPending && !isError && rules.length > 0 && (
        <section aria-label='録画ルール一覧' className='pb-16'>
          {rules.map((rule) => (
            <RuleRow key={rule.id} rule={rule} canEdit={canManageServer} />
          ))}
        </section>
      )}
    </>
  )
}

import { createFileRoute } from '@tanstack/react-router'
import { RuleForm } from '@/components/recording/rule-form'
import { Skeleton } from '@/components/ui/skeleton'
import { useCanManageServer } from '@/hooks/use-auth'
import { useChannels } from '@/hooks/use-channels'
import { useRecordingRule } from '@/hooks/use-recording-rules'

export const Route = createFileRoute('/recordings/rules/$id')({
  component: EditRulePage
})

function EditRulePage() {
  const canManageServer = useCanManageServer()
  const { id } = Route.useParams()
  const { data: channelsData } = useChannels()
  const channels = channelsData?.channels ?? []
  const { data: rule, isPending, isError } = useRecordingRule(id)

  if (!canManageServer) {
    return <div className='p-6 text-sm text-muted-foreground'>自動録画ルールの編集には管理者権限が必要です。</div>
  }

  return (
    <div className='flex h-full flex-col overflow-hidden'>
      {isPending && (
        <div className='flex flex-col gap-2 p-4'>
          {Array.from({ length: 6 }).map((_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: stable skeleton
            <Skeleton key={i} className='h-10 w-full rounded' />
          ))}
        </div>
      )}

      {isError && (
        <div className='px-4 py-12'>
          <div className='inline-block rounded-sm border border-destructive/30 bg-destructive/8 px-3.5 py-2.5 text-footnote text-destructive'>
            ルールが見つかりません（ID: {id}）
          </div>
        </div>
      )}

      {!isPending && !isError && rule && <RuleForm channels={channels} existing={rule} />}
    </div>
  )
}

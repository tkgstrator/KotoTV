import { createFileRoute } from '@tanstack/react-router'
import { RuleForm } from '@/components/recording/rule-form'
import { useCanManageServer } from '@/hooks/use-auth'
import { useChannels } from '@/hooks/use-channels'

export const Route = createFileRoute('/recordings/rules/new')({
  component: NewRulePage
})

function NewRulePage() {
  const canManageServer = useCanManageServer()
  const { data: channelsData } = useChannels()
  const channels = channelsData?.channels ?? []

  if (!canManageServer) {
    return <div className='p-6 text-sm text-muted-foreground'>自動録画ルールの作成には管理者権限が必要です。</div>
  }

  return (
    <div className='flex h-full flex-col overflow-hidden'>
      <RuleForm channels={channels} />
    </div>
  )
}

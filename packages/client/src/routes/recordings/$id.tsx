import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, Download, FileCog, Shield, ShieldOff, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { EncodeTriggerDialog } from '@/components/recording/encode-trigger-dialog'
import {
  AudioTracksSection,
  MetadataSummarySection,
  RecordingEncodeJobsSection,
  TsDiagnosticsSection
} from '@/components/recording/recording-inspector-sections'
import { DeleteRecordingDialog } from '@/components/recording/recording-list-items'
import { StatusChip } from '@/components/shared/status-chip'
import { PageHeader } from '@/components/shell/page-header'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useChannels } from '@/hooks/use-channels'
import { useRecording, useRecordingEvents, useToggleRecordingProtected } from '@/hooks/use-recordings'

export const Route = createFileRoute('/recordings/$id')({
  component: RecordingInspectorPage
})

function RecordingInspectorPage() {
  const { id } = Route.useParams()
  // Keyed by recording so param-only navigation resets dialog state.
  return <RecordingInspector key={id} id={id} />
}

function BackLink() {
  return (
    <Button asChild variant='ghost' size='sm' className='h-8 gap-1 px-2 text-footnote'>
      <Link to='/recordings/completed'>
        <ArrowLeft className='size-4' />
        録画一覧
      </Link>
    </Button>
  )
}

function RecordingInspector({ id }: { id: string }) {
  const { data: rec, isPending, isError, error } = useRecording(id)
  const { data: channelsData } = useChannels()
  const toggleProtected = useToggleRecordingProtected()
  const [encodeOpen, setEncodeOpen] = useState(false)
  const navigate = useNavigate()

  useRecordingEvents()

  if (isPending) {
    return (
      <>
        <PageHeader ariaLabel='録画インスペクタ' className='items-center gap-2 border-b border-border px-4'>
          <BackLink />
        </PageHeader>
        <div className='mx-auto flex w-full max-w-[1360px] flex-col gap-4 px-4 py-5 sm:px-6'>
          <Skeleton className='h-6 w-64' />
          <Skeleton className='h-40 w-full' />
          <Skeleton className='h-24 w-full' />
        </div>
      </>
    )
  }

  const is404 = isError && error instanceof Error && error.message.includes('404')
  if (is404) {
    return (
      <>
        <PageHeader ariaLabel='録画インスペクタ' className='items-center gap-2 border-b border-border px-4'>
          <BackLink />
        </PageHeader>
        <div className='mx-auto flex w-full max-w-[1360px] flex-col items-start gap-3 px-4 py-12 sm:px-6'>
          <p className='text-subheadline font-semibold text-foreground'>この録画は削除されました</p>
          <p className='text-footnote text-muted-foreground'>この録画は削除されたか、存在しません。</p>
          <Button asChild variant='outline' size='sm' className='h-8 gap-1.5 px-3 text-footnote'>
            <Link to='/recordings/completed'>
              <ArrowLeft className='size-4' />
              録画一覧へ戻る
            </Link>
          </Button>
        </div>
      </>
    )
  }

  if (!rec) {
    return (
      <>
        <PageHeader ariaLabel='録画インスペクタ' className='items-center gap-2 border-b border-border px-4'>
          <BackLink />
        </PageHeader>
        <div className='mx-auto flex w-full max-w-[1360px] flex-col items-start gap-2 px-4 py-12 sm:px-6'>
          <p className='text-subheadline font-semibold text-foreground'>録画データを取得できませんでした</p>
          <p className='text-footnote text-muted-foreground'>
            {error instanceof Error ? error.message : '不明なエラー'}
          </p>
        </div>
      </>
    )
  }

  const channelName = channelsData?.channels.find((c) => c.id === rec.channelId)?.name
  const hasFile = rec.filePath !== null
  const isRecording = rec.status === 'recording'

  return (
    <>
      <PageHeader
        ariaLabel='録画インスペクタ'
        className='flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2 sm:px-6'
      >
        <BackLink />
        <h1 className='min-w-0 flex-1 truncate text-subheadline font-bold text-foreground'>{rec.title}</h1>
        {isRecording ? (
          <StatusChip variant='rec' dot size='sm'>
            録画中
          </StatusChip>
        ) : rec.status === 'failed' ? (
          <StatusChip variant='err' size='sm'>
            失敗
          </StatusChip>
        ) : (
          <StatusChip variant='done' size='sm'>
            完了
          </StatusChip>
        )}
        {rec.protected && (
          <StatusChip variant='info' size='sm'>
            保護
          </StatusChip>
        )}
        <div className='flex items-center gap-1'>
          <Button
            variant='outline'
            size='sm'
            className='h-8 gap-1.5 px-2.5 text-footnote'
            disabled={toggleProtected.isPending}
            onClick={() => toggleProtected.mutate({ id: rec.id, protected: !rec.protected })}
          >
            {rec.protected ? <ShieldOff className='size-4' /> : <Shield className='size-4' />}
            {rec.protected ? '保護解除' : '保護'}
          </Button>
          <Button
            variant='outline'
            size='sm'
            className='h-8 gap-1.5 px-2.5 text-footnote'
            disabled={!hasFile || isRecording}
            onClick={() => setEncodeOpen(true)}
          >
            <FileCog className='size-4' />
            エンコード
          </Button>
          {hasFile ? (
            <Button asChild variant='outline' size='sm' className='h-8 gap-1.5 px-2.5 text-footnote'>
              <a href={`/api/recordings/${rec.id}/file`} download>
                <Download className='size-4' />
                ダウンロード
              </a>
            </Button>
          ) : (
            <Button variant='outline' size='sm' className='h-8 gap-1.5 px-2.5 text-footnote' disabled>
              <Download className='size-4' />
              ダウンロード
            </Button>
          )}
          {!isRecording && (
            <DeleteRecordingDialog rec={rec} onDeleted={() => navigate({ to: '/recordings/completed' })}>
              <Button
                variant='outline'
                size='sm'
                className='h-8 gap-1.5 px-2.5 text-footnote text-destructive hover:bg-destructive/10 hover:text-destructive'
              >
                <Trash2 className='size-4' />
                削除
              </Button>
            </DeleteRecordingDialog>
          )}
        </div>
      </PageHeader>

      <div className='mx-auto w-full max-w-[1360px] px-4 pb-16 sm:px-6'>
        <MetadataSummarySection rec={rec} channelName={channelName} />
        <TsDiagnosticsSection rec={rec} />
        <AudioTracksSection recordingId={rec.id} enabled={hasFile && rec.status !== 'failed'} />
        <RecordingEncodeJobsSection recordingId={rec.id} onPickProfile={() => setEncodeOpen(true)} />
      </div>

      <EncodeTriggerDialog recording={encodeOpen ? rec : null} onOpenChange={setEncodeOpen} />
    </>
  )
}

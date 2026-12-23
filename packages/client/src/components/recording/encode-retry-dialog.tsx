import { RotateCw } from 'lucide-react'
import { useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { useTriggerEncode } from '@/hooks/use-encode-jobs'
import type { EncodeJob } from '@/types/encode-profile'

/** Whether re-queuing this job needs explicit confirmation (it deletes the source recording afterwards). */
export function retryNeedsConfirmation(job: Pick<EncodeJob, 'deleteOriginal'>): boolean {
  return job.deleteOriginal
}

/**
 * Retry action for a failed/cancelled encode job, shared by the inspector and `/recordings/encoding`.
 * Re-queues with the same profile when known (asking for confirmation when `deleteOriginal` is set),
 * otherwise defers to `onPickProfile`.
 */
export function RetryEncodeButton({
  job,
  onPickProfile,
  title
}: {
  job: EncodeJob
  onPickProfile: (job: EncodeJob) => void
  /** Recording title used for the accessible label and confirmation text. */
  title?: string | null | undefined
}) {
  const trigger = useTriggerEncode()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const label = title ?? job.recordingTitle ?? job.recordingId

  function requeue() {
    if (!job.profileId) return
    trigger.mutate({
      recordingId: job.recordingId,
      body: { profileId: job.profileId, timing: job.timing, deleteOriginal: job.deleteOriginal }
    })
  }

  function handleClick() {
    if (!job.profileId) return onPickProfile(job)
    if (retryNeedsConfirmation(job)) return setConfirmOpen(true)
    requeue()
  }

  return (
    <>
      <Button
        variant='ghost'
        size='sm'
        className='h-7 gap-1 px-2 text-caption font-semibold text-muted-foreground hover:text-foreground'
        disabled={trigger.isPending}
        aria-label={`${label} を再試行`}
        onClick={handleClick}
      >
        <RotateCw className='size-3.5' />
        再試行
      </Button>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>元の録画ファイルを削除して再試行しますか？</AlertDialogTitle>
            <AlertDialogDescription>
              このジョブは「元ファイルを削除」が有効です。「{label}
              」のエンコードが完了すると、元の録画ファイルは削除され、元に戻せません。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className='text-footnote'>戻る</AlertDialogCancel>
            <AlertDialogAction variant='destructive' className='text-footnote' onClick={requeue}>
              削除して再試行
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

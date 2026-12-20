import { Pencil, Plus, Star, TimerReset, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { BenchmarkHistory } from '@/components/settings/benchmark-history'
import { ProfileDialog } from '@/components/settings/encode-profile-dialog'
import { SectHead } from '@/components/settings/settings-shared'
import { StatusChip } from '@/components/shared/status-chip'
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
import { Dialog, DialogTrigger } from '@/components/ui/dialog'
import {
  useBenchmarkEncodeProfile,
  useCreateEncodeProfile,
  useDeleteEncodeProfile,
  useEncodeProfiles,
  useUpdateEncodeProfile
} from '@/hooks/use-encode-profiles'
import {
  EMPTY_DRAFT,
  HW_LABELS,
  QUALITY_LABELS,
  RATE_LABELS,
  TIMING_LABELS,
  toBenchmarkRequest,
  toDraft
} from '@/lib/encode-profile-options'
import { cn } from '@/lib/utils'
import type { CreateEncodeProfile, EncodeProfile } from '@/types/encode-profile'

export function EncodeTab() {
  const { data, isPending, isError } = useEncodeProfiles()
  const createMutation = useCreateEncodeProfile()
  const updateMutation = useUpdateEncodeProfile()
  const deleteMutation = useDeleteEncodeProfile()
  const benchmarkMutation = useBenchmarkEncodeProfile()
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<EncodeProfile | null>(null)
  const [remeasuringId, setRemeasuringId] = useState<string | null>(null)

  const profiles = data?.profiles ?? []

  async function handleCreate(draft: CreateEncodeProfile) {
    try {
      await createMutation.mutateAsync(draft)
      toast.success('プロファイルを作成しました')
      setCreating(false)
    } catch (err) {
      toast.error(`作成失敗: ${err instanceof Error ? err.message : 'unknown'}`)
    }
  }

  async function handleUpdate(id: string, draft: CreateEncodeProfile) {
    try {
      await updateMutation.mutateAsync({ id, data: draft })
      toast.success('プロファイルを更新しました')
      setEditing(null)
    } catch (err) {
      toast.error(`更新失敗: ${err instanceof Error ? err.message : 'unknown'}`)
    }
  }

  async function handleDelete(id: string) {
    try {
      await deleteMutation.mutateAsync(id)
      toast.success('プロファイルを削除しました')
    } catch (err) {
      toast.error(`削除失敗: ${err instanceof Error ? err.message : 'unknown'}`)
    }
  }

  async function handleSetDefault(profile: EncodeProfile) {
    if (profile.isDefault) return
    try {
      await updateMutation.mutateAsync({ id: profile.id, data: { isDefault: true } })
      toast.success(`「${profile.name}」を既定にしました`)
    } catch (err) {
      toast.error(`更新失敗: ${err instanceof Error ? err.message : 'unknown'}`)
    }
  }

  async function handleRemeasure(profile: EncodeProfile) {
    setRemeasuringId(profile.id)
    try {
      await benchmarkMutation.mutateAsync(toBenchmarkRequest(profile, profile.id))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (
        /busy/i.test(msg) ||
        (err instanceof Error && 'status' in err && (err as { status?: number }).status === 409)
      ) {
        toast.error('他のプロファイルを検証中です')
      } else {
        toast.error(msg)
      }
    } finally {
      setRemeasuringId(null)
    }
  }

  return (
    <div className='px-5 pb-10 font-sans max-[480px]:px-2.5'>
      <SectHead
        action={
          <Dialog open={creating} onOpenChange={setCreating}>
            <DialogTrigger asChild>
              <Button size='sm' className='h-8 gap-1.5 px-3 text-footnote'>
                <Plus className='size-4' />
                新規プロファイル
              </Button>
            </DialogTrigger>
            <ProfileDialog
              open={creating}
              onOpenChange={setCreating}
              initial={EMPTY_DRAFT}
              title='エンコードプロファイルを追加'
              submitLabel='作成'
              onSubmit={handleCreate}
              isPending={createMutation.isPending}
            />
          </Dialog>
        }
      >
        エンコードプロファイル
      </SectHead>
      <p className='mb-4 text-footnote text-muted-foreground'>
        録画ルール・手動予約から参照できる変換プロファイル。既定に指定した 1 件は新規ルール作成時の初期値になります。
      </p>

      {isError && (
        <div className='inline-block rounded-sm border border-destructive/30 bg-destructive/8 px-3.5 py-2.5 text-footnote text-destructive'>
          プロファイル一覧を取得できません
        </div>
      )}

      {!isError && !isPending && profiles.length === 0 && (
        <p className='py-8 text-center text-footnote text-muted-foreground'>
          プロファイルがまだありません。サーバー初回起動時に既定プロファイルが自動作成されるので、
          しばらく待ってから再読み込みしてください。
        </p>
      )}

      {profiles.length > 0 && (
        <div className='overflow-hidden rounded-[4px] border border-border'>
          {profiles.map((p) => (
            <div
              key={p.id}
              className='flex items-center gap-3 border-b border-border bg-card px-4 py-3 last:border-b-0'
            >
              <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
                <div className='flex items-baseline gap-2'>
                  <span className='truncate text-body font-semibold text-foreground'>{p.name}</span>
                  {p.isDefault && (
                    <StatusChip variant='info' size='sm'>
                      既定
                    </StatusChip>
                  )}
                </div>
                <div className='flex flex-wrap items-center gap-1.5 text-footnote text-muted-foreground'>
                  <span className='uppercase'>{p.codec}</span>
                  <span>·</span>
                  {p.mode === 'simple' ? (
                    <span>{QUALITY_LABELS[p.quality]}</span>
                  ) : p.rateControl === 'cqp' ? (
                    <span>CQP {p.qpValue}</span>
                  ) : (
                    <span>
                      {RATE_LABELS[p.rateControl]} {p.bitrateKbps}kbps
                    </span>
                  )}
                  <span>·</span>
                  <span>{TIMING_LABELS[p.timing]}</span>
                  <span>·</span>
                  <span>{HW_LABELS[p.hwAccel]}</span>
                  {p.deleteOriginal && (
                    <>
                      <span>·</span>
                      <span
                        className='text-amber-600 dark:text-amber-400'
                        title='エンコード完了後に元の録画ファイルを削除します'
                      >
                        元ファイル削除
                      </span>
                    </>
                  )}
                </div>
              </div>
              <Button
                variant='ghost'
                size='icon'
                className='size-9 text-muted-foreground hover:text-foreground'
                onClick={() => handleRemeasure(p)}
                disabled={remeasuringId !== null}
                aria-label='このプロファイルで再測定'
              >
                <TimerReset className={cn('size-4', remeasuringId === p.id && 'animate-spin')} />
              </Button>
              <Button
                variant='ghost'
                size='icon'
                className='size-9 text-muted-foreground hover:text-foreground'
                onClick={() => handleSetDefault(p)}
                disabled={p.isDefault || updateMutation.isPending}
                aria-label='既定にする'
              >
                <Star className={cn('size-4', p.isDefault && 'fill-primary text-primary')} />
              </Button>
              <Button
                variant='ghost'
                size='icon'
                className='size-9 text-muted-foreground hover:text-foreground'
                onClick={() => setEditing(p)}
                aria-label='編集'
              >
                <Pencil className='size-4' />
              </Button>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    variant='ghost'
                    size='icon'
                    className='size-9 text-destructive hover:bg-destructive/10 hover:text-destructive'
                    disabled={deleteMutation.isPending}
                    aria-label='削除'
                  >
                    <Trash2 className='size-4' />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>プロファイルを削除しますか？</AlertDialogTitle>
                    <AlertDialogDescription>
                      「{p.name}」を削除します。このプロファイルを参照していたルール・予約は
                      「エンコードしない」扱いに戻ります。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel className='text-footnote'>キャンセル</AlertDialogCancel>
                    <AlertDialogAction
                      variant='destructive'
                      className='text-footnote'
                      onClick={() => handleDelete(p.id)}
                    >
                      削除
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          ))}
        </div>
      )}

      {editing && (
        <ProfileDialog
          key={editing.id}
          open={editing !== null}
          onOpenChange={(v) => !v && setEditing(null)}
          initial={toDraft(editing)}
          title='エンコードプロファイルを編集'
          submitLabel='更新'
          onSubmit={(draft) => handleUpdate(editing.id, draft)}
          isPending={updateMutation.isPending}
          existingProfileId={editing.id}
        />
      )}

      <BenchmarkHistory />
    </div>
  )
}

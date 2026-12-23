import { Pencil, Plus, Star, TimerReset, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { BenchmarkHistory } from '@/components/settings/benchmark-history'
import { EncodeConcurrencySection } from '@/components/settings/encode-concurrency-section'
import { ProfileDialog } from '@/components/settings/encode-profile-dialog'
import { SectHead } from '@/components/settings/settings-shared'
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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogTrigger } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  useBenchmarkEncodeProfile,
  useCreateEncodeProfile,
  useDeleteEncodeProfile,
  useEncodeProfiles,
  useUpdateEncodeProfile
} from '@/hooks/use-encode-profiles'
import {
  BENCHMARK_UNSUPPORTED_TITLE,
  EMPTY_DRAFT,
  HW_FULL_LABELS,
  HW_LABELS,
  isBenchmarkSupportedForCodec,
  QUALITY_LABELS,
  RATE_LABELS,
  RESOLUTION_LABELS,
  rateControlLabel,
  TIMING_LABELS,
  toBenchmarkRequest,
  toDraft
} from '@/lib/encode-profile-options'
import { cn } from '@/lib/utils'
import type { CreateEncodeProfile, EncodeProfile } from '@/types/encode-profile'

function qualitySummary(p: EncodeProfile): string {
  const base =
    p.mode === 'simple'
      ? `${QUALITY_LABELS[p.quality]}画質`
      : p.rateControl === 'cqp'
        ? `${rateControlLabel(p.hwAccel, 'cqp')} ${p.qpValue}`
        : `${RATE_LABELS[p.rateControl]} ${p.bitrateKbps} kbps`
  return p.keepOriginalResolution ? base : `${base} · ${RESOLUTION_LABELS[p.resolution]}`
}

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
    <div className='mx-auto w-full max-w-[1360px] px-4 pb-10 font-sans sm:px-6'>
      <EncodeConcurrencySection />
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
        <div className='overflow-hidden rounded-lg border border-border bg-card'>
          <Table>
            <TableHeader>
              <TableRow className='hover:bg-transparent'>
                <TableHead className='pl-4'>プロファイル</TableHead>
                <TableHead className='hidden md:table-cell'>コーデック / 品質</TableHead>
                <TableHead className='hidden md:table-cell'>ハードウェア</TableHead>
                <TableHead className='hidden md:table-cell'>実行タイミング</TableHead>
                <TableHead className='pr-4 text-right'>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {profiles.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className='min-w-0 pl-4 align-middle'>
                    <div className='flex flex-wrap items-center gap-1.5'>
                      <span className='truncate font-semibold text-foreground'>{p.name}</span>
                      {p.isDefault && <Badge variant='default'>既定</Badge>}
                      {p.deleteOriginal && (
                        <Badge variant='warning' title='エンコード完了後に元の録画ファイルを削除します'>
                          元ファイル削除
                        </Badge>
                      )}
                    </div>
                    <div className='mt-1.5 flex flex-wrap items-center gap-1.5 md:hidden'>
                      <Badge variant='outline' className='font-mono uppercase'>
                        {p.codec}
                      </Badge>
                      <Badge variant='secondary'>{HW_LABELS[p.hwAccel]}</Badge>
                      <span className='text-xs tabular-nums text-muted-foreground'>{qualitySummary(p)}</span>
                      <span className='text-xs text-muted-foreground'>{TIMING_LABELS[p.timing]}</span>
                    </div>
                  </TableCell>
                  <TableCell className='hidden align-middle md:table-cell'>
                    <div className='flex flex-wrap items-center gap-2'>
                      <Badge variant='outline' className='font-mono uppercase'>
                        {p.codec}
                      </Badge>
                      <span className='text-sm tabular-nums text-muted-foreground'>{qualitySummary(p)}</span>
                    </div>
                  </TableCell>
                  <TableCell className='hidden align-middle md:table-cell'>
                    <Badge variant='secondary' title={HW_FULL_LABELS[p.hwAccel]}>
                      {HW_LABELS[p.hwAccel]}
                    </Badge>
                  </TableCell>
                  <TableCell className='hidden align-middle text-sm text-muted-foreground md:table-cell'>
                    {TIMING_LABELS[p.timing]}
                  </TableCell>
                  <TableCell className='pr-4 align-middle'>
                    <div className='flex items-center justify-end gap-0.5'>
                      <Button
                        variant='ghost'
                        size='icon-sm'
                        className='text-muted-foreground hover:text-foreground'
                        onClick={() => handleRemeasure(p)}
                        disabled={remeasuringId !== null || !isBenchmarkSupportedForCodec(p.codec)}
                        title={
                          isBenchmarkSupportedForCodec(p.codec) ? 'ベンチマーク再測定' : BENCHMARK_UNSUPPORTED_TITLE
                        }
                        aria-label='ベンチマーク再測定'
                      >
                        <TimerReset className={cn('size-4', remeasuringId === p.id && 'animate-spin')} />
                      </Button>
                      <Button
                        variant='ghost'
                        size='icon-sm'
                        className='text-muted-foreground hover:text-foreground'
                        onClick={() => handleSetDefault(p)}
                        disabled={p.isDefault || updateMutation.isPending}
                        title='既定に設定'
                        aria-label='既定に設定'
                      >
                        <Star className={cn('size-4', p.isDefault && 'fill-primary text-primary')} />
                      </Button>
                      <Button
                        variant='ghost'
                        size='icon-sm'
                        className='text-muted-foreground hover:text-foreground'
                        onClick={() => setEditing(p)}
                        title='編集'
                        aria-label='編集'
                      >
                        <Pencil className='size-4' />
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button
                            variant='ghost'
                            size='icon-sm'
                            className='text-destructive hover:bg-destructive/10 hover:text-destructive'
                            disabled={deleteMutation.isPending}
                            title='削除'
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
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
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

      <div className='mt-8'>
        <BenchmarkHistory />
      </div>
    </div>
  )
}

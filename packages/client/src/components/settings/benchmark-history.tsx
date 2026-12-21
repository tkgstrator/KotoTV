import { format, toDate } from 'date-fns'
import { ja } from 'date-fns/locale'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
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
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useBenchmarkHistory, useDeleteBenchmarkHistory } from '@/hooks/use-encode-profiles'
import { HW_FULL_LABELS, HW_LABELS } from '@/lib/encode-profile-options'
import { cn } from '@/lib/utils'

/** Collapsible table of past encoder benchmark runs (extracted from the encode tab). */
export function BenchmarkHistory() {
  const history = useBenchmarkHistory()
  const deleteHistoryMutation = useDeleteBenchmarkHistory()

  return (
    <>
      <SectHead>ベンチマーク履歴</SectHead>
      <details className='rounded-[4px] border border-border bg-card'>
        <summary className='flex cursor-pointer items-center justify-between gap-2 px-4 py-2.5 text-body font-semibold'>
          <span>ベンチマーク履歴</span>
          <span className='flex items-center gap-2 text-footnote text-muted-foreground'>
            <span>{history.data?.items.length ?? 0} 件</span>
            {(history.data?.items.length ?? 0) > 0 && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant='ghost' size='icon' className='size-7' onClick={(e) => e.stopPropagation()}>
                    <Trash2 className='size-3.5 text-muted-foreground' />
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent onClick={(e) => e.stopPropagation()}>
                  <AlertDialogHeader>
                    <AlertDialogTitle>ベンチマーク履歴を削除</AlertDialogTitle>
                    <AlertDialogDescription>
                      すべてのベンチマーク履歴を削除します。この操作は取り消せません。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>キャンセル</AlertDialogCancel>
                    <AlertDialogAction
                      variant='destructive'
                      disabled={deleteHistoryMutation.isPending}
                      onClick={() => {
                        deleteHistoryMutation.mutate(undefined, {
                          onSuccess: () => toast.success('ベンチマーク履歴を削除しました'),
                          onError: () => toast.error('削除に失敗しました')
                        })
                      }}
                    >
                      削除
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </span>
        </summary>
        <div className='border-t border-border'>
          {history.isLoading ? (
            <p className='py-6 text-center text-footnote text-muted-foreground'>読み込み中…</p>
          ) : history.data?.items.length === 0 ? (
            <p className='py-6 text-center text-footnote text-muted-foreground'>
              まだベンチマーク履歴はありません — プロファイルを保存すると記録されます。
            </p>
          ) : (
            <div className='max-h-[400px] overflow-auto'>
              <Table className='w-full text-footnote'>
                <TableHeader>
                  <TableRow className='border-b border-border bg-muted/40 text-left text-caption2 font-semibold uppercase tracking-wider text-muted-foreground'>
                    <TableHead className='h-auto whitespace-normal font-semibold text-muted-foreground w-[140px] px-3 py-2'>
                      プロファイル
                    </TableHead>
                    <TableHead className='h-auto whitespace-normal font-semibold text-muted-foreground px-3 py-2'>
                      コーデック
                    </TableHead>
                    <TableHead className='h-auto whitespace-normal font-semibold text-muted-foreground px-3 py-2'>
                      HW支援
                    </TableHead>
                    <TableHead className='h-auto whitespace-normal font-semibold text-muted-foreground px-3 py-2'>
                      解像度
                    </TableHead>
                    <TableHead className='h-auto whitespace-normal font-semibold text-muted-foreground px-3 py-2 tabular-nums'>
                      fps
                    </TableHead>
                    <TableHead className='h-auto whitespace-normal font-semibold text-muted-foreground px-3 py-2'>
                      実行日
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {history.data?.items.map((row) => (
                    <TableRow key={row.id} className='border-b border-border/50 last:border-b-0'>
                      <TableCell className='whitespace-normal w-[140px] px-3 py-2'>
                        {row.profileName ? (
                          <TooltipProvider>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className='block max-w-[140px] truncate text-foreground'>{row.profileName}</span>
                              </TooltipTrigger>
                              <TooltipContent side='right' className='max-w-[320px]'>
                                <p className='break-words text-caption2'>{row.profileName}</p>
                              </TooltipContent>
                            </Tooltip>
                          </TooltipProvider>
                        ) : (
                          <span className='text-muted-foreground'>—</span>
                        )}
                      </TableCell>
                      <TableCell className='whitespace-normal px-3 py-2 uppercase'>{row.codec}</TableCell>
                      <TableCell className='whitespace-normal px-3 py-2' title={HW_FULL_LABELS[row.hwAccel]}>
                        {HW_LABELS[row.hwAccel]}
                      </TableCell>
                      {/* Benchmark always runs at 1080p regardless of the profile's target — pin the label. */}
                      <TableCell className='whitespace-normal px-3 py-2 text-muted-foreground'>1080p</TableCell>
                      <TableCell
                        className={cn(
                          'whitespace-normal px-3 py-2 tabular-nums',
                          row.ok ? 'text-foreground' : 'text-destructive'
                        )}
                      >
                        {row.ok || !row.reason ? (
                          <span>{row.fps.toFixed(1)}</span>
                        ) : (
                          <TooltipProvider>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span>{row.fps.toFixed(1)}</span>
                              </TooltipTrigger>
                              <TooltipContent side='left' className='max-w-[320px]'>
                                <p className='break-words font-mono text-caption2'>{row.reason.slice(0, 500)}</p>
                              </TooltipContent>
                            </Tooltip>
                          </TooltipProvider>
                        )}
                      </TableCell>
                      <TableCell className='whitespace-normal px-3 py-2 tabular-nums text-muted-foreground'>
                        {format(toDate(row.createdAt), 'yyyy/MM/dd HH:mm', { locale: ja })}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      </details>
    </>
  )
}

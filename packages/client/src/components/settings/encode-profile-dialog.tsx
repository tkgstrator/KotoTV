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
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useBenchmarkEncodeProfile } from '@/hooks/use-encode-profiles'
import {
  CODEC_VALUES,
  HW_LABELS,
  type ProfileDraft,
  QUALITY_LABELS,
  QUALITY_PRESETS,
  RATE_LABELS,
  RESOLUTION_LABELS,
  TIMING_LABELS,
  TOGGLE_ON_CLS,
  toBenchmarkRequest
} from '@/lib/encode-profile-options'
import { cn } from '@/lib/utils'
import type {
  BenchmarkResponse,
  CreateEncodeProfile,
  EncodeMode,
  HwAccelType,
  RateControl,
  Resolution
} from '@/types/encode-profile'
import type { EncodeCodec, EncodeQuality, EncodeTiming } from '@/types/recording-rule'

export function ProfileDialog({
  open,
  onOpenChange,
  initial,
  title,
  submitLabel,
  onSubmit,
  isPending,
  existingProfileId
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  initial: ProfileDraft
  title: string
  submitLabel: string
  onSubmit: (draft: CreateEncodeProfile) => void
  isPending: boolean
  existingProfileId?: string
}) {
  const [draft, setDraft] = useState<ProfileDraft>(initial)
  const [pendingBenchResult, setPendingBenchResult] = useState<BenchmarkResponse | null>(null)
  const benchmark = useBenchmarkEncodeProfile()

  // Reset the draft every time the dialog opens (or targets another profile), however it was opened:
  // the create dialog stays mounted, so a previous `deleteOriginal: true` must never leak into the next one.
  const sessionKey = `${open ? 'open' : 'closed'}:${existingProfileId ?? 'new'}`
  const [seenSessionKey, setSeenSessionKey] = useState(sessionKey)
  if (sessionKey !== seenSessionKey) {
    setSeenSessionKey(sessionKey)
    if (open) {
      setDraft(initial)
      setPendingBenchResult(null)
    }
  }

  function handleOpenChange(v: boolean) {
    if (v) {
      setDraft(initial)
      setPendingBenchResult(null)
    }
    onOpenChange(v)
  }

  async function handleSave() {
    try {
      const res = await benchmark.mutateAsync(toBenchmarkRequest(draft, existingProfileId))
      if (res.ok) {
        onSubmit(draft)
      } else {
        setPendingBenchResult(res)
      }
    } catch (err) {
      setPendingBenchResult({
        ok: false,
        fps: 0,
        wallSeconds: 0,
        reason: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const buttonLabel = benchmark.isPending ? '検証中…' : isPending ? '保存中…' : submitLabel

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className='sm:max-w-[600px]'>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <div className='flex flex-col gap-4'>
            <div className='flex flex-col gap-1.5'>
              <Label className='text-footnote font-semibold text-muted-foreground'>プロファイル名</Label>
              <Input
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder='例: HEVC 省容量'
                className='h-9 text-body'
                autoFocus
              />
            </div>
            <div className='grid grid-cols-2 items-start gap-4'>
              <div className='flex flex-col gap-1.5'>
                <Label className='text-footnote font-semibold text-muted-foreground'>コーデック</Label>
                <ToggleGroup
                  type='single'
                  variant='outline'
                  value={draft.codec}
                  onValueChange={(v) => v && setDraft((d) => ({ ...d, codec: v as EncodeCodec }))}
                  className='gap-1'
                >
                  {CODEC_VALUES.map((c) => (
                    <ToggleGroupItem key={c} value={c} className={cn('h-9 px-3 text-body uppercase', TOGGLE_ON_CLS)}>
                      {c}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </div>
              <div className='flex flex-col gap-1.5'>
                <div className='flex items-center justify-between gap-2'>
                  <Label className='text-footnote font-semibold text-muted-foreground'>プリセット</Label>
                  <ToggleGroup
                    type='single'
                    variant='outline'
                    value={draft.mode}
                    onValueChange={(v) => v && setDraft((d) => ({ ...d, mode: v as EncodeMode }))}
                    className='gap-1'
                  >
                    <ToggleGroupItem value='simple' className={cn('h-8 px-3 text-footnote', TOGGLE_ON_CLS)}>
                      シンプル
                    </ToggleGroupItem>
                    <ToggleGroupItem value='advanced' className={cn('h-8 px-3 text-footnote', TOGGLE_ON_CLS)}>
                      詳細
                    </ToggleGroupItem>
                  </ToggleGroup>
                </div>
                {draft.mode === 'simple' ? (
                  <ToggleGroup
                    type='single'
                    variant='outline'
                    value={draft.quality}
                    onValueChange={(v) => {
                      if (!v) return
                      const quality = v as EncodeQuality
                      const preset = QUALITY_PRESETS[quality]
                      setDraft((d) => ({ ...d, quality, ...preset }))
                    }}
                    className='gap-1'
                  >
                    {(['high', 'medium', 'low'] as const).map((q) => (
                      <ToggleGroupItem key={q} value={q} className={cn('h-9 px-3 text-body', TOGGLE_ON_CLS)}>
                        {QUALITY_LABELS[q]}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                ) : (
                  <div className='flex flex-col gap-2.5 rounded-md border border-border bg-card/40 px-3 py-2.5'>
                    <div className='flex flex-col gap-1'>
                      <Label className='text-footnote font-semibold text-muted-foreground'>レートコントロール</Label>
                      <ToggleGroup
                        type='single'
                        variant='outline'
                        value={draft.rateControl}
                        onValueChange={(v) => v && setDraft((d) => ({ ...d, rateControl: v as RateControl }))}
                        className='gap-1'
                      >
                        {(['cbr', 'vbr', 'cqp'] as const).map((r) => (
                          <ToggleGroupItem
                            key={r}
                            value={r}
                            className={cn('h-9 px-3 text-body uppercase', TOGGLE_ON_CLS)}
                          >
                            {RATE_LABELS[r]}
                          </ToggleGroupItem>
                        ))}
                      </ToggleGroup>
                    </div>
                    {draft.rateControl === 'cqp' ? (
                      <div className='flex flex-col gap-1'>
                        <Label className='text-footnote font-semibold text-muted-foreground'>QP 値</Label>
                        <div className='flex items-center gap-1.5'>
                          <Input
                            type='number'
                            min={0}
                            max={51}
                            value={draft.qpValue}
                            onChange={(e) => setDraft((d) => ({ ...d, qpValue: Number(e.target.value) }))}
                            className='h-9 w-24 tabular-nums text-body'
                          />
                          <span className='text-caption2 text-muted-foreground'>(0=最高〜51=最低)</span>
                        </div>
                      </div>
                    ) : (
                      <div className='flex flex-col gap-1'>
                        <Label className='text-footnote font-semibold text-muted-foreground'>ビットレート</Label>
                        <div className='flex items-center gap-1.5'>
                          <Input
                            type='number'
                            min={500}
                            max={80000}
                            step={100}
                            value={draft.bitrateKbps}
                            onChange={(e) => setDraft((d) => ({ ...d, bitrateKbps: Number(e.target.value) }))}
                            className='h-9 w-28 tabular-nums text-body'
                          />
                          <span className='text-footnote text-muted-foreground'>kbps</span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className='flex flex-col gap-1.5'>
              <div className='flex items-center justify-between gap-2'>
                <Label className='text-footnote font-semibold text-muted-foreground'>解像度</Label>
                <div className='flex items-center gap-2'>
                  <span className='text-footnote text-muted-foreground'>オリジナルを維持</span>
                  <Switch
                    aria-label='オリジナルの解像度を維持'
                    checked={draft.keepOriginalResolution}
                    onCheckedChange={(v) => setDraft((d) => ({ ...d, keepOriginalResolution: v }))}
                  />
                </div>
              </div>
              {!draft.keepOriginalResolution && (
                <ToggleGroup
                  type='single'
                  variant='outline'
                  value={draft.resolution}
                  onValueChange={(v) => v && setDraft((d) => ({ ...d, resolution: v as Resolution }))}
                  className='gap-1'
                >
                  {(['hd1080', 'hd720', 'sd480'] as const).map((r) => (
                    <ToggleGroupItem key={r} value={r} className={cn('h-9 px-3 text-body', TOGGLE_ON_CLS)}>
                      {RESOLUTION_LABELS[r]}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              )}
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label className='text-footnote font-semibold text-muted-foreground'>タイミング</Label>
              <ToggleGroup
                type='single'
                variant='outline'
                value={draft.timing}
                onValueChange={(v) => v && setDraft((d) => ({ ...d, timing: v as EncodeTiming }))}
                className='gap-1'
              >
                {(['immediate', 'idle'] as const).map((t) => (
                  <ToggleGroupItem key={t} value={t} className={cn('h-9 px-3 text-body', TOGGLE_ON_CLS)}>
                    {TIMING_LABELS[t]}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label className='text-footnote font-semibold text-muted-foreground'>ハードウェア支援</Label>
              <ToggleGroup
                type='single'
                variant='outline'
                value={draft.hwAccel}
                onValueChange={(v) => v && setDraft((d) => ({ ...d, hwAccel: v as HwAccelType }))}
                className='gap-1'
              >
                {(['cpu', 'nvenc', 'vaapi'] as const).map((h) => (
                  <ToggleGroupItem key={h} value={h} className={cn('h-9 px-3 text-body', TOGGLE_ON_CLS)}>
                    {HW_LABELS[h]}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>
            <div className='flex items-center justify-between gap-3'>
              <Label className='cursor-pointer text-body text-foreground'>このプロファイルを既定にする</Label>
              <Switch checked={draft.isDefault} onCheckedChange={(v) => setDraft((d) => ({ ...d, isDefault: v }))} />
            </div>
            <div className='flex flex-col gap-1'>
              <div className='flex items-center justify-between gap-3'>
                <Label htmlFor='profile-delete-original' className='cursor-pointer text-body text-foreground'>
                  変換後に元ファイルを削除
                </Label>
                <Switch
                  id='profile-delete-original'
                  checked={draft.deleteOriginal}
                  onCheckedChange={(v) => setDraft((d) => ({ ...d, deleteOriginal: v }))}
                />
              </div>
              {draft.deleteOriginal && (
                <p className='text-footnote text-amber-600 dark:text-amber-400'>
                  エンコード完了後に元の録画ファイルが削除されます。元に戻すことはできません。
                </p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => onOpenChange(false)}>
              キャンセル
            </Button>
            <Button onClick={handleSave} disabled={benchmark.isPending || isPending || draft.name.trim().length === 0}>
              {buttonLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={pendingBenchResult !== null} onOpenChange={(v) => !v && setPendingBenchResult(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>ベンチマークが基準を満たしませんでした</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className='flex flex-col gap-1 text-body'>
                <span>
                  平均 {pendingBenchResult?.fps.toFixed(1)} fps / 処理時間 {pendingBenchResult?.wallSeconds.toFixed(1)}{' '}
                  秒
                </span>
                <span>リアルタイム再生 (29.97 fps) を下回っています。</span>
                <span>このまま保存すると、録画キューが詰まる可能性があります。</span>
                {pendingBenchResult?.reason && (
                  <pre className='mt-2 max-h-40 overflow-auto rounded bg-muted p-2 text-caption2 font-mono'>
                    {pendingBenchResult.reason}
                  </pre>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              variant='destructive'
              onClick={() => {
                onSubmit(draft)
                setPendingBenchResult(null)
              }}
            >
              このまま保存
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

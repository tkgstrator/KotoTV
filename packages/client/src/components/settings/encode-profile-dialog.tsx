import { useEffect, useRef, useState } from 'react'
import { Field, QUALITY_OPTIONS } from '@/components/settings/encode-profile-fields'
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useBenchmarkEncodeProfile } from '@/hooks/use-encode-profiles'
import {
  HW_ACCEL_OPTIONS,
  HW_NOTES,
  isBenchmarkSupportedForCodec,
  isCodecSupportedForHwAccel,
  type ProfileDraft,
  QUALITY_PRESETS,
  RESOLUTION_LABELS,
  rateControlLabel,
  TIMING_LABELS,
  TOGGLE_ON_CLS,
  toBenchmarkRequest,
  visibleCodecsForDraft,
  withHwAccel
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
  const [codecAutoSwitched, setCodecAutoSwitched] = useState(false)
  const benchmark = useBenchmarkEncodeProfile()

  // Reset the draft whenever the dialog opens or retargets (the create dialog stays mounted).
  const sessionKey = `${open ? 'open' : 'closed'}:${existingProfileId ?? 'new'}`
  const [seenSessionKey, setSeenSessionKey] = useState(sessionKey)
  if (sessionKey !== seenSessionKey) {
    setSeenSessionKey(sessionKey)
    if (open) resetDraft()
  }

  function resetDraft() {
    setDraft(initial)
    setPendingBenchResult(null)
    setCodecAutoSwitched(false)
  }

  // Fences async saves: bumped on every session change/unmount so stale benchmark results are dropped.
  const sessionRef = useRef(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionKey re-runs the effect to fence sessions
  useEffect(() => () => void sessionRef.current++, [sessionKey])

  const busy = benchmark.isPending || isPending

  function handleOpenChange(v: boolean) {
    if (!v && busy) return
    if (v) resetDraft()
    onOpenChange(v)
  }

  async function handleSave() {
    const session = sessionRef.current
    try {
      const res = isBenchmarkSupportedForCodec(draft.codec)
        ? await benchmark.mutateAsync(toBenchmarkRequest(draft, existingProfileId))
        : null
      if (session !== sessionRef.current) return
      if (!res || res.ok) {
        onSubmit(draft)
      } else {
        setPendingBenchResult(res)
      }
    } catch (err) {
      if (session !== sessionRef.current) return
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
        <DialogContent
          className='max-h-[85vh] overflow-y-auto sm:max-w-[560px]'
          onInteractOutside={(e) => busy && e.preventDefault()}
          onEscapeKeyDown={(e) => busy && e.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <fieldset disabled={busy} className='m-0 flex min-w-0 flex-col gap-5 border-0 p-0'>
            <Field label='プロファイル名'>
              <Input
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder='例: HEVC 省容量'
                autoFocus
              />
            </Field>

            <div className='flex flex-col gap-2'>
              <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
                <Field label='ハードウェア支援'>
                  <Select
                    value={draft.hwAccel}
                    onValueChange={(v) => {
                      const { draft: next, codecAutoSwitched: switched } = withHwAccel(draft, v as HwAccelType)
                      setDraft(next)
                      setCodecAutoSwitched(switched)
                    }}
                  >
                    <SelectTrigger className='w-full'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {HW_ACCEL_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label='コーデック'>
                  <Select
                    value={draft.codec}
                    onValueChange={(v) => {
                      if (!isCodecSupportedForHwAccel(v as EncodeCodec, draft.hwAccel)) return
                      setCodecAutoSwitched(false)
                      setDraft((d) => ({ ...d, codec: v as EncodeCodec }))
                    }}
                  >
                    <SelectTrigger className='w-full font-mono uppercase'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {visibleCodecsForDraft(draft.codec).map((c) => (
                        <SelectItem
                          key={c}
                          value={c}
                          disabled={!isCodecSupportedForHwAccel(c, draft.hwAccel)}
                          className='font-mono uppercase'
                        >
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
              {HW_NOTES[draft.hwAccel] && (
                <p className='text-footnote text-muted-foreground'>{HW_NOTES[draft.hwAccel]}</p>
              )}
              {codecAutoSwitched && (
                <p className='text-footnote text-amber-600 dark:text-amber-400'>
                  VP9 は選択したハードウェア支援に非対応のため AVC に切り替えました
                </p>
              )}
            </div>

            <Field label='画質設定'>
              <Tabs value={draft.mode} onValueChange={(v) => setDraft((d) => ({ ...d, mode: v as EncodeMode }))}>
                <TabsList className='w-full'>
                  <TabsTrigger value='simple'>シンプル</TabsTrigger>
                  <TabsTrigger value='advanced'>詳細</TabsTrigger>
                </TabsList>
                <TabsContent value='simple' className='pt-2'>
                  <ToggleGroup
                    type='single'
                    variant='outline'
                    value={draft.quality}
                    onValueChange={(v) => {
                      if (!v) return
                      const quality = v as EncodeQuality
                      setDraft((d) => ({ ...d, quality, ...QUALITY_PRESETS[quality] }))
                    }}
                    className='w-full'
                  >
                    {QUALITY_OPTIONS.map(([q, label]) => (
                      <ToggleGroupItem key={q} value={q} className={cn('h-9 flex-1', TOGGLE_ON_CLS)}>
                        {label}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </TabsContent>
                <TabsContent value='advanced' className='grid grid-cols-1 gap-4 pt-2 sm:grid-cols-2'>
                  <Field label='レートコントロール'>
                    <Select
                      value={draft.rateControl}
                      onValueChange={(v) => setDraft((d) => ({ ...d, rateControl: v as RateControl }))}
                    >
                      <SelectTrigger className='w-full'>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(['cbr', 'vbr', 'cqp'] as const).map((r) => (
                          <SelectItem key={r} value={r}>
                            {rateControlLabel(draft.hwAccel, r)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  {draft.rateControl === 'cqp' ? (
                    <Field label='QP / ICQ 値 (0=最高〜51=最低)'>
                      <Input
                        type='number'
                        min={0}
                        max={51}
                        value={draft.qpValue}
                        onChange={(e) => setDraft((d) => ({ ...d, qpValue: Number(e.target.value) }))}
                        className='tabular-nums'
                      />
                    </Field>
                  ) : (
                    <Field label='ビットレート kbps'>
                      <Input
                        type='number'
                        min={500}
                        max={80000}
                        step={100}
                        value={draft.bitrateKbps}
                        onChange={(e) => setDraft((d) => ({ ...d, bitrateKbps: Number(e.target.value) }))}
                        className='tabular-nums'
                      />
                    </Field>
                  )}
                </TabsContent>
              </Tabs>
            </Field>

            <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
              <Field label='解像度'>
                <div className='flex items-center justify-between gap-3 rounded-md py-1'>
                  <Label htmlFor='profile-keep-res' className='cursor-pointer text-body font-normal'>
                    元の解像度を維持
                  </Label>
                  <Switch
                    id='profile-keep-res'
                    checked={draft.keepOriginalResolution}
                    onCheckedChange={(v) => setDraft((d) => ({ ...d, keepOriginalResolution: v }))}
                  />
                </div>
                {!draft.keepOriginalResolution && (
                  <Select
                    value={draft.resolution}
                    onValueChange={(v) => setDraft((d) => ({ ...d, resolution: v as Resolution }))}
                  >
                    <SelectTrigger className='w-full'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {(['hd1080', 'hd720', 'sd480'] as const).map((r) => (
                        <SelectItem key={r} value={r}>
                          {RESOLUTION_LABELS[r]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <Field label='実行タイミング'>
                <Select
                  value={draft.timing}
                  onValueChange={(v) => setDraft((d) => ({ ...d, timing: v as EncodeTiming }))}
                >
                  <SelectTrigger className='w-full'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(['immediate', 'idle'] as const).map((t) => (
                      <SelectItem key={t} value={t}>
                        {TIMING_LABELS[t]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>

            <div className='flex items-center justify-between gap-3'>
              <Label htmlFor='profile-is-default' className='cursor-pointer text-body text-foreground'>
                このプロファイルを既定にする
              </Label>
              <Switch
                id='profile-is-default'
                checked={draft.isDefault}
                onCheckedChange={(v) => setDraft((d) => ({ ...d, isDefault: v }))}
              />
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
          </fieldset>
          <DialogFooter>
            <Button variant='outline' disabled={busy} onClick={() => onOpenChange(false)}>
              キャンセル
            </Button>
            <Button onClick={handleSave} disabled={busy || draft.name.trim().length === 0}>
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

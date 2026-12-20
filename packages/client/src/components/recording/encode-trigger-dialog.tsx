import type { Recording } from '@server/schemas/recording.dto'
import { Check } from 'lucide-react'
import type * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useTriggerEncode } from '@/hooks/use-encode-jobs'
import { useEncodeProfiles } from '@/hooks/use-encode-profiles'
import { buildEncodeRequest, profileSummary, TOGGLE_ON_CLS } from '@/lib/encode-profile-options'
import { cn } from '@/lib/utils'
import type { EncodeProfile } from '@/types/encode-profile'
import type { EncodeTiming } from '@/types/recording-rule'

const TIMING_OPTIONS: readonly { value: EncodeTiming; label: string }[] = [
  { value: 'immediate', label: '今すぐ' },
  { value: 'idle', label: 'アイドル時' }
]

interface EncodeTriggerDialogProps {
  /** Recording to encode; `null` closes the dialog. */
  recording: Pick<Recording, 'id' | 'title'> | null
  onOpenChange: (open: boolean) => void
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <p className='text-footnote font-semibold text-muted-foreground'>{children}</p>
}

/** Manual post-recording encode: profile, timing and `deleteOriginal` → `POST /api/recordings/:id/encode`. */
export function EncodeTriggerDialog({ recording, onOpenChange }: EncodeTriggerDialogProps) {
  const { data, isPending: profilesPending, isError: profilesError, refetch } = useEncodeProfiles()
  const trigger = useTriggerEncode()
  const profiles = useMemo<EncodeProfile[]>(() => data?.profiles ?? [], [data])
  const [profileId, setProfileId] = useState<string | null>(null)
  const [timing, setTiming] = useState<EncodeTiming>('immediate')
  const [deleteOriginal, setDeleteOriginal] = useState(false)

  const selected = profiles.find((p) => p.id === profileId) ?? null

  // Seed the form from the default profile once per opened recording (a background profile
  // refetch must not clobber an in-progress selection).
  const recordingId = recording?.id ?? null
  const seededForRef = useRef<string | null>(null)
  useEffect(() => {
    if (!recordingId) {
      seededForRef.current = null
      return
    }
    if (seededForRef.current === recordingId || profilesPending) return
    seededForRef.current = recordingId
    const initial = profiles.find((p) => p.isDefault) ?? profiles[0] ?? null
    setProfileId(initial?.id ?? null)
    setTiming(initial?.timing ?? 'immediate')
    setDeleteOriginal(initial?.deleteOriginal ?? false)
  }, [recordingId, profiles, profilesPending])

  const pickProfile = (p: EncodeProfile) => {
    setProfileId(p.id)
    setTiming(p.timing)
    setDeleteOriginal(p.deleteOriginal)
  }

  // Never submit without an explicit, loaded profile: an empty body would let the server apply its
  // default profile, whose `deleteOriginal` the user never saw.
  const canSubmit = buildEncodeRequest({ profilesPending, profilesError, selected, timing, deleteOriginal }) !== null

  const submit = () => {
    if (!recording) return
    const body = buildEncodeRequest({ profilesPending, profilesError, selected, timing, deleteOriginal })
    if (!body) return
    trigger.mutate({ recordingId: recording.id, body }, { onSuccess: () => onOpenChange(false) })
  }

  return (
    <Dialog open={recording !== null} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-[480px]'>
        <DialogHeader>
          <DialogTitle>エンコード</DialogTitle>
          <DialogDescription className='truncate'>{recording?.title}</DialogDescription>
        </DialogHeader>

        <div className='flex flex-col gap-4'>
          <div className='flex flex-col gap-1.5'>
            <SectionLabel>プロファイル</SectionLabel>
            {profilesPending ? (
              <p className='py-2 text-footnote text-muted-foreground'>読み込み中…</p>
            ) : profilesError ? (
              <div className='flex items-center justify-between gap-3 py-2'>
                <p role='alert' className='text-footnote text-destructive'>
                  プロファイルを読み込めませんでした。
                </p>
                <Button variant='outline' size='sm' onClick={() => void refetch()}>
                  再読み込み
                </Button>
              </div>
            ) : profiles.length === 0 ? (
              <p className='py-2 text-footnote text-muted-foreground'>
                エンコードプロファイルが設定されていません。設定画面でプロファイルを作成してください。
              </p>
            ) : (
              <fieldset className='flex flex-col'>
                <legend className='sr-only'>プロファイル</legend>
                {profiles.map((p) => {
                  const active = p.id === profileId
                  return (
                    <button
                      key={p.id}
                      type='button'
                      aria-pressed={active}
                      onClick={() => pickProfile(p)}
                      className={cn(
                        'flex items-center gap-2.5 border-b border-border/60 px-1 py-2 text-left transition-colors last:border-b-0',
                        'hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        active && 'bg-primary/5'
                      )}
                    >
                      <Check className={cn('size-4 shrink-0 text-primary', active ? 'opacity-100' : 'opacity-0')} />
                      <span className='flex min-w-0 flex-1 flex-col'>
                        <span className='truncate text-body font-semibold text-foreground'>
                          {p.name}
                          {p.isDefault && <span className='ml-1.5 text-footnote text-muted-foreground'>既定</span>}
                        </span>
                        <span className='truncate text-footnote text-muted-foreground'>{profileSummary(p)}</span>
                      </span>
                    </button>
                  )
                })}
              </fieldset>
            )}
          </div>

          {selected && (
            <>
              <div className='flex flex-col gap-1.5'>
                <SectionLabel>実行タイミング</SectionLabel>
                <ToggleGroup
                  type='single'
                  variant='outline'
                  value={timing}
                  onValueChange={(v) => v && setTiming(v as EncodeTiming)}
                  className='gap-1'
                >
                  {TIMING_OPTIONS.map((o) => (
                    <ToggleGroupItem key={o.value} value={o.value} className={cn('h-9 px-3 text-body', TOGGLE_ON_CLS)}>
                      {o.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </div>

              <div className='flex flex-col gap-1'>
                <div className='flex items-center justify-between gap-3'>
                  <Label htmlFor='encode-delete-original' className='cursor-pointer text-body text-foreground'>
                    変換後に元ファイルを削除
                  </Label>
                  <Switch id='encode-delete-original' checked={deleteOriginal} onCheckedChange={setDeleteOriginal} />
                </div>
                {deleteOriginal && (
                  <p className='text-footnote text-amber-600 dark:text-amber-400'>
                    エンコード完了後に元の録画ファイルが削除されます。
                  </p>
                )}
              </div>
            </>
          )}
        </div>

        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            キャンセル
          </Button>
          <Button onClick={submit} disabled={trigger.isPending || !canSubmit}>
            {trigger.isPending ? '送信中…' : 'エンコードを開始'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

import { AudioLines, Check } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  type AudioTrack,
  audioSelectionSummary,
  DUAL_MONO_OPTIONS,
  type DualMonoMode,
  formatAudioTrackLabel,
  LIVE_AUDIO_TRACK_INDEXES,
  shouldShowAudioPicker,
  shouldShowDualMonoPicker,
  shouldShowTrackPicker
} from '@/lib/audio-track-utils'
import { cn } from '@/lib/utils'

export interface AudioTrackPickerProps {
  /**
   * Probed tracks (recording playback). `undefined` means live: tracks cannot be probed up front,
   * so the picker offers tracks 1/2 and the dual-mono modes on a best-effort basis.
   */
  tracks?: readonly AudioTrack[] | undefined
  audioTrackIndex: number
  dualMonoMode: DualMonoMode
  onChange: (audioTrackIndex: number, dualMonoMode: DualMonoMode) => void
  disabled?: boolean
}

interface MenuOption {
  key: string
  label: string
  selected: boolean
  onSelect: () => void
}

function MenuGroup({ label, options }: { label: string; options: MenuOption[] }) {
  return (
    <fieldset className='py-1'>
      <legend className='px-2.5 pb-1 pt-1.5 font-mono text-[0.625rem] font-bold uppercase tracking-[0.12em] text-muted-foreground'>
        {label}
      </legend>
      {options.map((o) => (
        <button
          key={o.key}
          type='button'
          aria-pressed={o.selected}
          onClick={o.onSelect}
          className={cn(
            'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[0.75rem] transition-colors hover:bg-muted/60',
            'focus-visible:outline-none focus-visible:bg-muted/60',
            o.selected ? 'font-semibold text-foreground' : 'text-muted-foreground'
          )}
        >
          <Check className={cn('size-3 shrink-0', o.selected ? 'opacity-100 text-primary' : 'opacity-0')} />
          <span className='min-w-0 truncate'>{o.label}</span>
        </button>
      ))}
    </fieldset>
  )
}

/** Compact audio track + dual-mono (主/副/主+副) selector for the player control bar. */
export function AudioTrackPicker({ tracks, audioTrackIndex, dualMonoMode, onChange, disabled }: AudioTrackPickerProps) {
  const [open, setOpen] = useState(false)
  const isLive = tracks === undefined
  if (!isLive && !shouldShowAudioPicker(tracks, audioTrackIndex)) return null

  const select = (index: number, mode: DualMonoMode) => {
    setOpen(false)
    if (index !== audioTrackIndex || mode !== dualMonoMode) onChange(index, mode)
  }

  const showTracks = isLive || shouldShowTrackPicker(tracks)
  const showDualMono = isLive || shouldShowDualMonoPicker(tracks, audioTrackIndex)

  const trackOptions: MenuOption[] = isLive
    ? LIVE_AUDIO_TRACK_INDEXES.map((i) => ({
        key: `t${i}`,
        label: `音声 ${i + 1}`,
        selected: i === audioTrackIndex,
        // Dual-mono mode is per-track; a new track starts from the original mix.
        onSelect: () => select(i, i === audioTrackIndex ? dualMonoMode : 'both')
      }))
    : tracks.map((t) => ({
        key: `t${t.index}`,
        label: formatAudioTrackLabel(t),
        selected: t.index === audioTrackIndex,
        onSelect: () => select(t.index, t.index === audioTrackIndex ? dualMonoMode : 'both')
      }))

  const dualMonoOptions: MenuOption[] = DUAL_MONO_OPTIONS.map((o) => ({
    key: o.value,
    label: o.label,
    selected: o.value === dualMonoMode,
    onSelect: () => select(audioTrackIndex, o.value)
  }))

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant='ghost'
          size='sm'
          disabled={disabled}
          aria-label='音声切替'
          className='h-7 gap-1 rounded border border-border px-2 font-mono text-[0.6875rem] font-normal'
        >
          <AudioLines className='size-3.5' />
          <span className='max-[480px]:hidden'>{audioSelectionSummary(audioTrackIndex, dualMonoMode)}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-64 p-0 py-1'>
        <div>
          {showTracks && <MenuGroup label='音声トラック' options={trackOptions} />}
          {showTracks && showDualMono && <div aria-hidden='true' className='mx-2.5 h-px bg-border' />}
          {showDualMono && <MenuGroup label='デュアルモノ' options={dualMonoOptions} />}
        </div>
      </PopoverContent>
    </Popover>
  )
}

import { createFileRoute, Link } from '@tanstack/react-router'
import { format } from 'date-fns'
import { Activity, ChevronLeft, Circle, Square } from 'lucide-react'
import { useRef, useState } from 'react'
import { DiagnosticSidebar, LogLine } from '@/components/live/diagnostic-sidebar'
import { UpNextPanel } from '@/components/live/up-next-panel'
import { HlsPlayer } from '@/components/player/hls-player'
import { MpegtsPlayer } from '@/components/player/mpegts-player'
import { PlayerControls } from '@/components/player/player-controls'
import { StatusChip } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { useChannels } from '@/hooks/use-channels'
import { type StreamModeChoice, usePlaybackPrefs } from '@/hooks/use-playback-prefs'
import { useCreateRecording, useDeleteRecording, useRecordings } from '@/hooks/use-recordings'
import { useStream } from '@/hooks/use-stream'
import { DEFAULT_AUDIO_TRACK_INDEX, DEFAULT_DUAL_MONO_MODE, type DualMonoMode } from '@/lib/audio-track-utils'

export const Route = createFileRoute('/live/$channelId')({
  component: LivePage
})

const TYPE_LABEL: Record<string, string> = {
  GR: 'GR',
  BS: 'BS',
  CS: 'CS',
  SKY: 'SKY'
}

const DEFAULT_LIVE_AUDIO = { index: DEFAULT_AUDIO_TRACK_INDEX, mode: DEFAULT_DUAL_MONO_MODE } as const

function LivePage() {
  const { channelId } = Route.useParams()
  const { prefs, update: updatePrefs } = usePlaybackPrefs()
  const [codec, setCodec] = useState<'avc' | 'hevc'>(prefs.codec === 'hevc' ? 'hevc' : 'avc')
  const [quality, setQuality] = useState<'low' | 'mid' | 'high'>(
    prefs.quality === 'high' ? 'high' : prefs.quality === 'low' ? 'low' : 'mid'
  )
  const streamMode: StreamModeChoice = prefs.streamMode
  const [audio, setAudio] = useState<{ index: number; mode: DualMonoMode }>(DEFAULT_LIVE_AUDIO)
  // Every channel transition (including A → B → A where B was untouched) resets the audio selection
  // to the default mix during render, so the new channel's first stream request already uses it.
  // Codec / quality deliberately persist across channels.
  const [audioChannelId, setAudioChannelId] = useState(channelId)
  if (audioChannelId !== channelId) {
    setAudioChannelId(channelId)
    setAudio(DEFAULT_LIVE_AUDIO)
  }
  const audioTrackIndex = audioChannelId === channelId ? audio.index : DEFAULT_AUDIO_TRACK_INDEX
  const dualMonoMode = audioChannelId === channelId ? audio.mode : DEFAULT_DUAL_MONO_MODE
  const stream = useStream({
    type: 'live',
    channelId,
    codec,
    quality,
    mode: streamMode,
    audioTrackIndex,
    dualMonoMode
  })
  const videoRef = useRef<HTMLVideoElement>(null)
  const { data: channelsData } = useChannels()
  const { data: recordingsData } = useRecordings()
  const createRecording = useCreateRecording()
  const deleteRecording = useDeleteRecording()
  const channel = channelsData?.channels.find((c) => c.id === channelId)
  const currentProgram = channel?.currentProgram ?? null
  const activeSchedule = currentProgram
    ? recordingsData?.schedules.find(
        (s) => s.programId === currentProgram.id && (s.status === 'recording' || s.status === 'pending')
      )
    : undefined

  const handleToggleLiveRecord = () => {
    if (!currentProgram) return
    if (activeSchedule) {
      deleteRecording.mutate(activeSchedule.id)
      return
    }
    createRecording.mutate({
      channelId,
      programId: currentProgram.id,
      title: currentProgram.title,
      startAt: currentProgram.startAt,
      endAt: currentProgram.endAt
    })
  }

  const typeLabel = channel ? (TYPE_LABEL[channel.type] ?? channel.type) : null

  return (
    // min-h-0 so this flex-1 child can shrink below its intrinsic content
    // height; without it the video column's aspect-video well makes the
    // page spill past the AppShell <main> and creates a meaningless scroll.
    <div className='flex min-h-0 flex-1 flex-col overflow-hidden'>
      {/* App bar */}
      <header className='flex h-12 shrink-0 items-center gap-2 border-b border-border bg-card px-3'>
        <Link
          to='/'
          aria-label='チャンネルリストへ戻る'
          className='focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded'
        >
          <Button variant='ghost' size='icon' className='h-8 w-8' asChild>
            <span aria-hidden>
              <ChevronLeft className='size-5' />
            </span>
          </Button>
        </Link>

        {typeLabel && (
          <StatusChip variant='info' size='sm'>
            {typeLabel}
          </StatusChip>
        )}

        <span className='flex-1 truncate text-[0.875rem] font-bold'>
          {channel?.name ?? channelId}
          {channel?.channelNumber && (
            <span className='ml-1 text-[0.75rem] font-normal text-muted-foreground'>{channel.channelNumber}</span>
          )}
        </span>

        {currentProgram && (
          <Button
            variant={activeSchedule ? 'destructive' : 'outline'}
            size='sm'
            className='h-7 gap-1.5 px-2.5 text-[0.75rem]'
            disabled={createRecording.isPending || deleteRecording.isPending}
            onClick={handleToggleLiveRecord}
          >
            {activeSchedule ? (
              <>
                <Square className='size-3 fill-current' />
                録画停止
              </>
            ) : (
              <>
                <Circle className='size-3 fill-red-500 text-red-500' />
                今から録画
              </>
            )}
          </Button>
        )}

        {/* Diagnostic panel toggle — hidden by default; power users open it on demand */}
        <Sheet>
          <SheetTrigger asChild>
            <Button variant='ghost' size='icon' className='h-8 w-8' aria-label='動画情報を表示'>
              <Activity className='size-4' />
            </Button>
          </SheetTrigger>
          <SheetContent side='right' className='w-[280px] p-0 sm:max-w-[280px]'>
            <SheetHeader className='sr-only'>
              <SheetTitle>動画情報</SheetTitle>
            </SheetHeader>
            <DiagnosticSidebar sessionId={stream.sessionId} streamStatus={stream.status} videoRef={videoRef} />
          </SheetContent>
        </Sheet>
      </header>

      {/* Main area: video column + UpNext rail (YouTube-style).
          12 px breathing room on all sides so the player doesn't collide
          with the shell chrome or the viewport edge. 16 px gap between
          the two columns. Capped at 1784 px and centered so ultra-wide
          monitors don't stretch the video beyond YouTube's own max-width. */}
      <div className='mx-auto flex min-h-0 w-full flex-1 flex-col overflow-hidden lg:max-w-[1784px] lg:flex-row lg:gap-4 lg:p-3'>
        {/* Video column */}
        <div className='flex min-h-0 flex-1 flex-col gap-2 overflow-hidden lg:min-w-0'>
          {/* The video well is always 16:9 regardless of stream state so
              the PlayerControls bar doesn't jump around while the stream
              initializes — loading / error UI is rendered into the same
              reserved box that the player later replaces. */}
          <div className='aspect-video w-full' role='application' aria-label='ライブ映像プレイヤー'>
            {stream.status === 'error' ? (
              <div className='flex h-full w-full items-center justify-center p-6'>
                <div
                  role='alert'
                  className='max-w-[480px] rounded-md border border-border border-l-[3px] border-l-destructive bg-card p-4'
                >
                  <div className='mb-2.5 flex items-center gap-2'>
                    <StatusChip variant='fatal' size='sm'>
                      FATAL
                    </StatusChip>
                    <span className='text-[0.875rem] font-bold'>ストリームを開始できませんでした</span>
                  </div>
                  <p className='mb-3 text-[0.75rem] text-muted-foreground'>{stream.error?.message ?? '不明なエラー'}</p>
                  <div className='mb-3 max-h-[120px] overflow-y-auto rounded border border-border bg-background p-2'>
                    <LogLine ts={format(new Date(), 'HH:mm:ss.SSS')} level='err'>
                      [stream] {stream.error?.message ?? 'start failed'}
                    </LogLine>
                  </div>
                  <div className='flex gap-2'>
                    <Link to='/live/$channelId' params={{ channelId }}>
                      <Button size='sm'>再試行</Button>
                    </Link>
                    <Link to='/'>
                      <Button variant='outline' size='sm'>
                        チャンネルリストへ
                      </Button>
                    </Link>
                  </div>
                </div>
              </div>
            ) : stream.status === 'starting' || stream.status === 'idle' ? (
              <div className='flex h-full w-full flex-col items-center justify-center gap-3'>
                <div
                  role='status'
                  className='h-9 w-9 animate-spin rounded-full border-[2.5px] border-muted border-t-primary'
                >
                  <span className='sr-only'>ストリーム準備中</span>
                </div>
                <StatusChip variant='info' size='sm'>
                  INIT —{' '}
                  {streamMode === 'mpegts'
                    ? 'MPEG-TS ストリームを準備中'
                    : streamMode === 'll-hls'
                      ? 'LL-HLS パートを生成中'
                      : 'HLS セグメントを生成中'}
                </StatusChip>
              </div>
            ) : stream.mode === 'mpegts' ? (
              <MpegtsPlayer
                key={stream.sessionId}
                ref={videoRef}
                streamUrl={stream.playlistUrl ?? ''}
                ariaLabel={`${channel?.name ?? channelId} ライブ映像`}
                className='h-full w-full'
                onError={(err) => console.error('[MpegtsPlayer]', err)}
              />
            ) : (
              <HlsPlayer
                key={stream.sessionId}
                ref={videoRef}
                playlistUrl={stream.playlistUrl ?? ''}
                streamMode={stream.mode ?? 'hls'}
                ariaLabel={`${channel?.name ?? channelId} ライブ映像`}
                className='h-full w-full'
                onError={(err) => console.error('[HlsPlayer]', err)}
              />
            )}
          </div>

          {/* Controls bar — always present below video */}
          <PlayerControls
            isLive
            videoRef={videoRef}
            codec={codec}
            onCodecChange={setCodec}
            quality={quality}
            onQualityChange={setQuality}
            streamMode={streamMode}
            onStreamModeChange={(m) => updatePrefs({ streamMode: m, lowLatency: m !== 'hls' })}
            mediaKey={stream.status === 'ready' ? stream.sessionId : undefined}
            audio={{
              audioTrackIndex,
              dualMonoMode,
              onChange: (index, mode) => setAudio({ index, mode }),
              disabled: stream.status === 'starting'
            }}
          />
        </div>

        {/* Up-next rail for the current channel (lg+ only — stacks below on
            mobile). 402 px matches YouTube's secondary column width. */}
        <div className='hidden shrink-0 lg:block lg:w-[402px]'>
          <UpNextPanel channelId={channelId} />
        </div>
      </div>
    </div>
  )
}

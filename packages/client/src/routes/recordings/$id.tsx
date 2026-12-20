import { createFileRoute, Link } from '@tanstack/react-router'
import { format } from 'date-fns'
import { useCallback, useEffect, useRef, useState } from 'react'
import { HlsPlayer, type PendingSeekOutcome, userSeek } from '@/components/player/hls-player'
import { PlayerControls } from '@/components/player/player-controls'
import { EncodeTriggerDialog } from '@/components/recording/encode-trigger-dialog'
import { ErrorCard, PlayerHeader, Spinner, WELL_CLS } from '@/components/recording/recording-player-chrome'
import {
  ChapterPanel,
  FaultLog,
  InlineIdentityStrip,
  STUB_CHAPTERS,
  showResumeToast
} from '@/components/recording/recording-player-panels'
import { StatusChip } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useChannels } from '@/hooks/use-channels'
import { useClock } from '@/hooks/use-clock'
import { resolveResumeTarget, useRecordingPlaybackSync, useRecordingTracks } from '@/hooks/use-recording-playback'
import { useRecording, useRecordingEvents } from '@/hooks/use-recordings'
import { type StreamSource, streamRequestKey, useStream } from '@/hooks/use-stream'
import { DEFAULT_AUDIO_TRACK_INDEX, DEFAULT_DUAL_MONO_MODE, type DualMonoMode } from '@/lib/audio-track-utils'

export const Route = createFileRoute('/recordings/$id')({
  component: RecordingPlayerPage
})

interface AudioState {
  index: number
  mode: DualMonoMode
}

const DEFAULT_AUDIO: AudioState = { index: DEFAULT_AUDIO_TRACK_INDEX, mode: DEFAULT_DUAL_MONO_MODE }

/** Deferred seek bound to the stream request it is meant for; other streams never consume it. */
interface BoundPendingSeek {
  targetSec: number
  token: number
  streamKey: string
}

function recordingSource(recordingId: string, audio: AudioState): StreamSource {
  return { type: 'recording', recordingId, audioTrackIndex: audio.index, dualMonoMode: audio.mode }
}

function RecordingPlayerPage() {
  const { id } = Route.useParams()
  // Keyed by recording: param-only navigation remounts the subtree, resetting audio selection,
  // resume decision, pending seeks, retry generation and dialog state.
  return <RecordingPlayerBody key={id} id={id} />
}

function RecordingPlayerBody({ id }: { id: string }) {
  const { data: rec, isPending, isError, error, isFetching } = useRecording(id)
  const { data: channelsData } = useChannels()
  const [audio, setAudio] = useState<AudioState>(DEFAULT_AUDIO)
  const [retryGen, setRetryGen] = useState(0)
  const stream = useStream(recordingSource(id, audio), retryGen)
  const { data: tracksData } = useRecordingTracks(id, rec !== undefined && rec.status !== 'failed')
  // State-backed callback ref: effects re-run as soon as the <video> mounts, whatever arrives first.
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null)
  const attachVideo = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el
    setVideoEl(el)
  }, [])
  const clock = useClock()
  const [pendingSeek, setPendingSeek] = useState<BoundPendingSeek | null>(null)
  const seekTokenRef = useRef(0)
  const [encodeOpen, setEncodeOpen] = useState(false)
  const resumeDecidedRef = useRef(false)

  useRecordingEvents()

  const isChase = stream.isChase ?? rec?.status === 'recording'

  useRecordingPlaybackSync({
    recordingId: id,
    video: videoEl,
    sessionKey: stream.status === 'ready' ? stream.sessionId : undefined,
    isChase,
    seekPending: pendingSeek !== null
  })

  const bindSeek = useCallback((targetSec: number, streamKey: string): BoundPendingSeek => {
    seekTokenRef.current += 1
    return { targetSec, token: seekTokenRef.current, streamKey }
  }, [])

  // Resume once per page visit from the server-side position (wait for a fresh fetch so a
  // position saved moments ago by the previous visit is not missed).
  const streamKey = stream.key
  useEffect(() => {
    if (resumeDecidedRef.current || !rec || isFetching) return
    resumeDecidedRef.current = true
    const target = resolveResumeTarget(rec.playback, rec.durationSec)
    if (target === null) return
    setPendingSeek(bindSeek(target, streamKey))
    showResumeToast(target, () => {
      setPendingSeek(null)
      const v = videoRef.current
      if (v) userSeek(v, 0)
    })
  }, [rec, isFetching, streamKey, bindSeek])

  // A new FFmpeg session restarts at t=0, so carry the current position across an audio switch.
  // The seek is bound to the destination stream key so the outgoing player can never consume it.
  const handleAudioChange = useCallback(
    (index: number, mode: DualMonoMode) => {
      const next = { index, mode }
      const pos = pendingSeek?.targetSec ?? videoRef.current?.currentTime ?? 0
      setPendingSeek(pos >= 1 ? bindSeek(pos, streamRequestKey(recordingSource(id, next), retryGen)) : null)
      setAudio(next)
    },
    [pendingSeek, bindSeek, id, retryGen]
  )

  // Retry re-acquires a session (optionally with the default audio mix); an outstanding seek moves along.
  const retry = useCallback(
    (resetAudio: boolean) => {
      const nextAudio = resetAudio ? DEFAULT_AUDIO : audio
      const nextGen = retryGen + 1
      const nextKey = streamRequestKey(recordingSource(id, nextAudio), nextGen)
      setPendingSeek((p) => (p ? bindSeek(p.targetSec, nextKey) : p))
      if (resetAudio) setAudio(DEFAULT_AUDIO)
      setRetryGen(nextGen)
    },
    [audio, retryGen, id, bindSeek]
  )

  const onPendingSeekSettled = useCallback((token: number, _outcome: PendingSeekOutcome) => {
    setPendingSeek((p) => (p && p.token === token ? null : p))
  }, [])

  const activeSeek = pendingSeek && pendingSeek.streamKey === stream.key ? pendingSeek : null
  const isDefaultAudio = audio.index === DEFAULT_AUDIO.index && audio.mode === DEFAULT_AUDIO.mode

  if (isPending) {
    return (
      <div className='flex flex-1 flex-col overflow-hidden'>
        <PlayerHeader>
          <div aria-hidden='true' className='h-[18px] w-px bg-border' />
          <Skeleton className='h-3.5 w-48' />
          <div className='flex-1' />
          <StatusChip variant='info' size='sm'>
            LOADING
          </StatusChip>
        </PlayerHeader>
        <Spinner label='録画データ読み込み中' />
      </div>
    )
  }

  if (isError || !rec) {
    const is404 = error instanceof Error && error.message.includes('404')
    return (
      <div className='flex flex-1 flex-col overflow-hidden'>
        <PlayerHeader />
        <ErrorCard
          code={is404 ? '404' : 'ERR'}
          title={is404 ? '録画が見つかりません' : '録画データを取得できませんでした'}
          message={error instanceof Error ? error.message : '不明なエラー'}
          action={
            <Link to='/recordings'>
              <Button variant='outline' size='sm'>
                録画一覧へ戻る
              </Button>
            </Link>
          }
        />
      </div>
    )
  }

  const channelName = channelsData?.channels.find((c) => c.id === rec.channelId)?.name
  const dateLabel = rec.startedAt ? format(new Date(rec.startedAt), 'yyyy-MM-dd') : null
  const streamStatusVariant = stream.status === 'ready' ? 'ok' : stream.status === 'error' ? 'fatal' : 'info'
  const streamStatusLabel = stream.status === 'ready' ? 'OK' : stream.status === 'error' ? 'FATAL' : 'INIT'

  return (
    <div className='flex flex-1 flex-col overflow-hidden'>
      <PlayerHeader>
        <div aria-hidden='true' className='h-[18px] w-px bg-border' />
        <span className='font-mono text-[0.75rem] text-muted-foreground'>{channelName ?? rec.channelId}</span>
        <span aria-hidden='true' className='font-mono text-[0.75rem] text-border'>
          /
        </span>
        {dateLabel && <span className='font-mono text-[0.75rem] text-muted-foreground'>{dateLabel}</span>}
        <div className='flex-1' />
        {isChase ? (
          <StatusChip variant='rec' dot size='sm'>
            追っかけ再生
          </StatusChip>
        ) : (
          <StatusChip variant='done' size='sm'>
            VOD
          </StatusChip>
        )}
        <StatusChip variant={streamStatusVariant} size='sm'>
          {streamStatusLabel}
        </StatusChip>
        <span className='font-mono text-[0.75rem] font-semibold tabular-nums text-muted-foreground'>
          {format(clock, 'HH:mm:ss')}
        </span>
      </PlayerHeader>

      <div className='flex flex-1 flex-col overflow-hidden lg:flex-row'>
        <div className='flex min-w-0 flex-1 flex-col overflow-hidden'>
          {stream.status === 'error' ? (
            <ErrorCard
              code='FATAL'
              title='ストリームを開始できませんでした'
              message={stream.error?.message ?? '不明なエラー'}
              action={
                <div className='flex flex-wrap gap-2'>
                  <Button size='sm' onClick={() => retry(false)}>
                    再試行
                  </Button>
                  {!isDefaultAudio && (
                    <Button variant='outline' size='sm' onClick={() => retry(true)}>
                      デフォルト音声で再試行
                    </Button>
                  )}
                </div>
              }
            />
          ) : stream.status === 'starting' || stream.status === 'idle' ? (
            <Spinner label='ストリーム準備中' chip='INIT — HLS セグメントを生成中' />
          ) : (
            <div className={WELL_CLS} role='application' aria-label='録画映像プレイヤー'>
              <HlsPlayer
                key={stream.sessionId}
                ref={attachVideo}
                playlistUrl={stream.playlistUrl ?? ''}
                ariaLabel={`${rec.title} 録画映像`}
                className='max-h-full max-w-full'
                vod
                startPosition={0}
                pendingSeek={activeSeek}
                onPendingSeekSettled={onPendingSeekSettled}
                onError={(err) => console.error('[HlsPlayer]', err)}
              />
            </div>
          )}

          <InlineIdentityStrip
            rec={rec}
            channelName={channelName}
            isChase={isChase}
            onEncode={() => setEncodeOpen(true)}
          />

          <PlayerControls
            isLive={false}
            videoRef={videoRef}
            chapters={STUB_CHAPTERS}
            isChase={isChase}
            mediaKey={stream.status === 'ready' ? stream.sessionId : undefined}
            audio={{
              tracks: tracksData?.tracks ?? [],
              audioTrackIndex: audio.index,
              dualMonoMode: audio.mode,
              onChange: handleAudioChange,
              disabled: stream.status !== 'ready'
            }}
          />

          <FaultLog streamStatus={stream.status} sessionId={stream.sessionId} />
        </div>

        <ChapterPanel videoRef={videoRef} />
      </div>

      <EncodeTriggerDialog recording={encodeOpen ? rec : null} onOpenChange={setEncodeOpen} />
    </div>
  )
}

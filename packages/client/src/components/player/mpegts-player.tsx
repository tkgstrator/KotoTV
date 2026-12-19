import mpegts from 'mpegts.js'
import { forwardRef, useEffect, useRef } from 'react'
import { cn } from '@/lib/utils'

export interface MpegtsPlayerProps {
  streamUrl: string
  onError?: (err: Error) => void
  onReady?: () => void
  className?: string
  autoPlay?: boolean
  muted?: boolean
  ariaLabel?: string
}

/**
 * KonomiTV-style direct MPEG-TS live player powered by mpegts.js.
 * Streams raw transcoded MPEG-TS chunks into MSE / ManagedMediaSource with
 * aggressive live-edge buffer chasing (~0.9–1.5s latency).
 */
export const MpegtsPlayer = forwardRef<HTMLVideoElement, MpegtsPlayerProps>(
  ({ streamUrl, onError, onReady, className, autoPlay = true, muted = false, ariaLabel }, ref) => {
    const internalRef = useRef<HTMLVideoElement>(null)
    const videoRef = (ref as React.RefObject<HTMLVideoElement>) ?? internalRef

    const onErrorRef = useRef(onError)
    const onReadyRef = useRef(onReady)
    onErrorRef.current = onError
    onReadyRef.current = onReady

    useEffect(() => {
      const video = videoRef.current
      if (!video || !streamUrl) return

      if (!mpegts.getFeatureList().mseLivePlayback) {
        onErrorRef.current?.(new Error('MPEG-TS live playback (MSE) is not supported in this browser'))
        return
      }

      const player = mpegts.createPlayer(
        {
          type: 'mpegts',
          isLive: true,
          url: streamUrl
        },
        {
          enableWorker: true,
          enableStashBuffer: false,
          stashInitialSize: 128 * 1024,
          liveBufferLatencyChasing: true,
          liveBufferLatencyMaxLatency: 1.5,
          liveBufferLatencyMinRemain: 0.5,
          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 12,
          autoCleanupMinBackwardDuration: 6
        }
      )

      player.on(mpegts.Events.ERROR, (errorType: string, errorDetail: string) => {
        onErrorRef.current?.(new Error(`mpegts error: ${errorType} (${errorDetail})`))
      })

      player.attachMediaElement(video)
      player.load()

      if (autoPlay) {
        const playResult = player.play()
        if (playResult && typeof (playResult as Promise<void>).catch === 'function') {
          ;(playResult as Promise<void>).catch(() => {
            video.muted = true
            video.play().catch(() => {})
          })
        }
      }
      onReadyRef.current?.()

      return () => {
        try {
          player.pause()
          player.unload()
          player.detachMediaElement()
          player.destroy()
        } catch {
          // ignore cleanup races
        }
      }
    }, [streamUrl, autoPlay, videoRef])

    return (
      <video
        ref={videoRef}
        className={cn('object-contain', className)}
        controls={false}
        playsInline
        muted={muted}
        tabIndex={0}
        aria-label={ariaLabel ?? 'ライブ映像'}
      >
        <track kind='captions' />
      </video>
    )
  }
)
MpegtsPlayer.displayName = 'MpegtsPlayer'

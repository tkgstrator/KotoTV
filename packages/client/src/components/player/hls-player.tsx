import Hls from 'hls.js'
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import { decidePendingSeek, seekLanded } from '@/lib/pending-seek'
import { cn } from '@/lib/utils'

/** Dispatched on the <video> by user-initiated seeks so a deferred resume seek can step aside. */
export const USER_SEEK_EVENT = 'kototv:user-seek'

export function userSeek(video: HTMLVideoElement, seconds: number) {
  video.currentTime = Math.max(0, seconds)
  video.dispatchEvent(new Event(USER_SEEK_EVENT))
}

/** A seek that lands away from its target is retried this many times before giving up. */
const MAX_PENDING_SEEK_ATTEMPTS = 3

export type PendingSeekOutcome = 'seeked' | 'cancelled' | 'ended'

/** Deferred seek bound to one destination stream; `token` identifies it when it settles. */
export interface PendingSeek {
  targetSec: number
  token: number
}

export interface HlsPlayerProps {
  playlistUrl: string
  onError?: (err: Error) => void
  onReady?: () => void
  className?: string
  autoPlay?: boolean
  muted?: boolean
  ariaLabel?: string
  lowLatencyMode?: boolean
  streamMode?: 'hls' | 'hls-low' | 'll-hls'
  /**
   * Recording / chase playback (EVENT playlist). hls.js treats an open EVENT playlist as live and
   * would start near the live edge, so recordings pin `startPosition` (default 0).
   */
  vod?: boolean
  startPosition?: number
  /** Deferred seek (resume / audio switch). Applied once a seekable range contains the target. */
  pendingSeek?: PendingSeek | null
  onPendingSeekSettled?: (token: number, outcome: PendingSeekOutcome) => void
}

const MAX_RETRIES = 3

/**
 * Single HLS player component shared by live view and (Phase 5) recording
 * playback. Keeps hls.js initialization and cleanup self-contained so that
 * parent components only deal with stream lifecycle (useStream / useRecordingStream).
 *
 * forwardRef exposes the underlying <video> element so PlayerControls can
 * call play() / pause() and read/write muted without prop-drilling.
 */
export const HlsPlayer = forwardRef<HTMLVideoElement, HlsPlayerProps>(
  (
    {
      playlistUrl,
      onError,
      onReady,
      className,
      autoPlay = true,
      muted = false,
      ariaLabel,
      lowLatencyMode = false,
      streamMode,
      vod = false,
      startPosition,
      pendingSeek = null,
      onPendingSeekSettled
    },
    ref
  ) => {
    // Always drive the element through an internal ref; the forwarded ref (object or callback)
    // receives the same element, so callers can use a state-backed callback ref.
    const videoRef = useRef<HTMLVideoElement>(null)
    useImperativeHandle(ref, () => videoRef.current as HTMLVideoElement, [])
    /** Final duration once the playlist is closed (ENDLIST); null while an EVENT playlist still grows. */
    const finalDurationRef = useRef<number | null>(null)

    // Stash callbacks in refs so they don't retrigger the hls.js effect when
    // a parent passes inline arrow functions. Previously the effect re-ran
    // on every parent re-render (e.g. the 1 Hz useClock tick), destroying
    // and recreating the Hls instance — each rebuild fires several playlist
    // requests, which produced the "thousands of GET /playlist.m3u8" storm.
    const onErrorRef = useRef(onError)
    const onReadyRef = useRef(onReady)
    const onSettledRef = useRef(onPendingSeekSettled)
    const startPositionRef = useRef(startPosition)
    onErrorRef.current = onError
    onReadyRef.current = onReady
    onSettledRef.current = onPendingSeekSettled
    startPositionRef.current = startPosition

    useEffect(() => {
      const video = videoRef.current
      if (!video) return

      let retryCount = 0
      finalDurationRef.current = null

      // Prefer hls.js wherever it is supported (all Chromium / Firefox). Only
      // fall back to the native <video src> path for browsers that cannot
      // run hls.js (iOS Safari). Testing canPlayType() first was wrong —
      // Chromium returns "maybe" for application/vnd.apple.mpegurl even
      // though it does NOT really play HLS, which sent the <video> into a
      // tight playlist-polling retry loop (360 req/s).
      if (!Hls.isSupported()) {
        if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = playlistUrl
          const onNativeDuration = () => {
            finalDurationRef.current = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
          }
          video.addEventListener('durationchange', onNativeDuration)
          if (autoPlay) {
            // Try with sound first; if the browser blocks unmuted autoplay
            // (no prior user gesture / low MEI), fall back to muted playback.
            video.play().catch(() => {
              video.muted = true
              video.play().catch(() => {})
            })
          }
          onReadyRef.current?.()
          return () => video.removeEventListener('durationchange', onNativeDuration)
        }
        onErrorRef.current?.(new Error('HLS not supported in this browser'))
        return
      }

      const effectiveMode = streamMode ?? (lowLatencyMode ? 'll-hls' : 'hls')
      const hlsConfig = vod
        ? { startPosition: startPositionRef.current ?? 0 }
        : effectiveMode === 'll-hls'
          ? {
              lowLatencyMode: true,
              liveSyncDurationCount: 1.5,
              liveMaxLatencyDurationCount: 3,
              maxLiveSyncPlaybackRate: 1.08
            }
          : effectiveMode === 'hls-low'
            ? {
                lowLatencyMode: false,
                liveSyncDurationCount: 2,
                liveMaxLatencyDurationCount: 3.5,
                maxLiveSyncPlaybackRate: 1.08
              }
            : {}
      const hls = new Hls(hlsConfig)

      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return

        if (retryCount >= MAX_RETRIES) {
          onErrorRef.current?.(new Error(`hls fatal after ${MAX_RETRIES} retries: ${data.details}`))
          hls.destroy()
          return
        }

        retryCount++

        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            hls.startLoad()
            break
          case Hls.ErrorTypes.MEDIA_ERROR:
            hls.recoverMediaError()
            break
          default:
            onErrorRef.current?.(new Error(`hls fatal: ${data.details}`))
            hls.destroy()
        }
      })

      hls.on(Hls.Events.LEVEL_LOADED, (_e, data) => {
        finalDurationRef.current = data.details.live ? null : data.details.totalduration
      })

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        onReadyRef.current?.()
        if (autoPlay) {
          // Try with sound first; if the browser blocks unmuted autoplay
          // (no prior user gesture / low MEI), fall back to muted playback.
          video.play().catch(() => {
            video.muted = true
            video.play().catch(() => {})
          })
        }
      })

      hls.loadSource(playlistUrl)
      hls.attachMedia(video)

      return () => {
        hls.destroy()
      }
      // videoRef is a stable useRef; onError/onReady are captured via refs above.
      // Only playlistUrl, autoPlay, lowLatencyMode, streamMode and vod should re-init the player.
    }, [playlistUrl, autoPlay, lowLatencyMode, streamMode, vod])

    // Deferred seek: a fresh FFmpeg session starts at t=0, so seeking before the EVENT playlist
    // reaches the target would clamp to the edge. Wait until a seekable range contains the target,
    // seek, and only settle once `seeked` confirms the element actually landed there.
    const pendingToken = pendingSeek?.token ?? null
    const pendingTarget = pendingSeek?.targetSec ?? null
    useEffect(() => {
      const video = videoRef.current
      if (!video || pendingToken === null || pendingTarget === null) return
      const token = pendingToken
      const target = pendingTarget
      let settled = false
      let inFlight = false
      let attempts = 0
      const settle = (outcome: PendingSeekOutcome) => {
        if (settled) return
        settled = true
        onSettledRef.current?.(token, outcome)
      }
      const tryApply = () => {
        if (settled || inFlight) return
        const decision = decidePendingSeek({
          target,
          ended: video.ended,
          finalDurationSec: finalDurationRef.current,
          seekable: video.seekable
        })
        if (decision === 'ended') return settle('ended')
        if (decision === 'wait') return
        inFlight = true
        attempts += 1
        video.currentTime = target
      }
      const onSeeked = () => {
        if (settled || !inFlight) return
        inFlight = false
        if (seekLanded(video.currentTime, target)) return settle('seeked')
        if (attempts >= MAX_PENDING_SEEK_ATTEMPTS) return settle('cancelled')
        tryApply()
      }
      const onUserSeek = () => settle('cancelled')
      const onEnded = () => settle('ended')
      const events = ['loadedmetadata', 'durationchange', 'progress', 'timeupdate'] as const
      for (const e of events) video.addEventListener(e, tryApply)
      video.addEventListener('seeked', onSeeked)
      video.addEventListener('ended', onEnded)
      video.addEventListener(USER_SEEK_EVENT, onUserSeek)
      tryApply()
      return () => {
        for (const e of events) video.removeEventListener(e, tryApply)
        video.removeEventListener('seeked', onSeeked)
        video.removeEventListener('ended', onEnded)
        video.removeEventListener(USER_SEEK_EVENT, onUserSeek)
      }
    }, [pendingToken, pendingTarget])

    return (
      <video
        ref={videoRef}
        // Intrinsic sizing: the element itself takes the video's aspect
        // ratio within whatever max-h/max-w the caller passes. Explicit
        // h-full/w-full would force the <video> box to fill the parent and
        // letterbox the picture inside, eating vertical space.
        className={cn('object-contain', className)}
        controls={false}
        playsInline
        muted={muted}
        tabIndex={0}
        aria-label={ariaLabel ?? 'ライブ映像'}
      >
        {/* Captions track placeholder — actual subtitles wired in Phase 5 */}
        <track kind='captions' />
      </video>
    )
  }
)
HlsPlayer.displayName = 'HlsPlayer'

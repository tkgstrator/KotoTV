import type {
  PatchRecordingPlayback,
  Recording,
  RecordingHistoryItem,
  RecordingHistoryResponse,
  RecordingPlayback,
  RecordingTracksResponse
} from '@server/schemas/recording.dto'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import {
  createSyncTracker,
  isPlaybackSyncSettled,
  isValidSnapshotPosition,
  latestClientUpdatedAtMs,
  nextClientUpdatedAtMs,
  optimisticPlayback,
  type PlaybackSnapshot
} from '@/lib/playback-sync'

export type PlaybackHistoryFilter = 'all' | 'in_progress' | 'completed'

export const PLAYBACK_HISTORY_KEY = ['recordings', 'history'] as const
export const RESUME_MIN_SEC = 5
export const RESUME_TAIL_SEC = 10
export const PLAYBACK_SYNC_INTERVAL_MS = 10_000
const MAX_POSITION_SEC = 172_800

// ─── Pure helpers ───────────────────────────────────────────────────────────

/** Resume position for a saved playback, or null when starting from the top is the better default. */
export function resolveResumeTarget(
  playback: Pick<RecordingPlayback, 'positionSec' | 'durationSec' | 'completed'> | null | undefined,
  fallbackDurationSec?: number | null
): number | null {
  if (!playback || playback.completed) return null
  if (!Number.isFinite(playback.positionSec) || playback.positionSec < RESUME_MIN_SEC) return null
  const total = playback.durationSec ?? fallbackDurationSec ?? null
  if (total !== null && total > 0 && playback.positionSec >= total - RESUME_TAIL_SEC) return null
  return playback.positionSec
}

/** Only items that will actually resume (≥ 5 s in, not completed, not within the tail) are shown. */
export function resumableHistoryItems<
  T extends Pick<RecordingHistoryItem, 'playback'> & {
    recording: Pick<RecordingHistoryItem['recording'], 'status' | 'durationSec'>
  }
>(items: readonly T[]): T[] {
  return items.filter(
    (i) => i.recording.status !== 'failed' && resolveResumeTarget(i.playback, i.recording.durationSec) !== null
  )
}

/** Watched ratio (0..1) or null when the total duration is unknown. */
export function playbackProgressRatio(
  playback: Pick<RecordingPlayback, 'positionSec' | 'durationSec' | 'completed'> | null | undefined,
  fallbackDurationSec?: number | null
): number | null {
  if (!playback) return null
  if (playback.completed) return 1
  const total = playback.durationSec ?? fallbackDurationSec ?? null
  if (!total || total <= 0) return null
  return Math.min(1, Math.max(0, playback.positionSec / total))
}

interface SeekableLike {
  readonly length: number
  end(index: number): number
}

/** End of the last seekable range — the growing edge of an EVENT playlist. */
export function seekableEnd(seekable: SeekableLike | null | undefined): number | null {
  if (!seekable || seekable.length === 0) return null
  const end = seekable.end(seekable.length - 1)
  return Number.isFinite(end) && end > 0 ? end : null
}

/** `video.duration` is Infinity/NaN on an open EVENT playlist; fall back to the seekable end so scrubbers keep growing. */
export function effectiveVideoDuration(duration: number, seekable?: SeekableLike | null): number | null {
  if (Number.isFinite(duration) && duration > 0) return duration
  return seekableEnd(seekable)
}

export interface PlaybackPatchInput {
  positionSec: number
  durationSec: number | null
  isChase: boolean
  ended?: boolean
  nowMs: number
}

/**
 * Chase playback never reports a duration or completion (the file is still growing).
 * Completed VOD omits `completed` so the server's 95% rule decides — except on an explicit `ended`.
 */
export function buildPlaybackPatchBody(input: PlaybackPatchInput): PatchRecordingPlayback {
  const positionSec = Math.min(
    MAX_POSITION_SEC,
    Math.max(0, Number.isFinite(input.positionSec) ? input.positionSec : 0)
  )
  const body: PatchRecordingPlayback = { positionSec, clientUpdatedAtMs: Math.max(1, Math.floor(input.nowMs)) }
  if (input.isChase) {
    body.durationSec = null
    body.completed = false
    return body
  }
  const d = input.durationSec
  if (d !== null && Number.isFinite(d) && d > 0 && d <= MAX_POSITION_SEC) body.durationSec = d
  if (input.ended) body.completed = true
  return body
}

// ─── Network ────────────────────────────────────────────────────────────────

export function patchRecordingPlayback(recordingId: string, body: PatchRecordingPlayback, keepalive = false) {
  return fetch(`/api/recordings/${encodeURIComponent(recordingId)}/playback`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    keepalive
  })
}

/** Watch history. 401/404 (no scope / pre-Phase-2 server) silently degrade to an empty list. */
export function usePlaybackHistory(filter: PlaybackHistoryFilter = 'all', limit = 50) {
  return useQuery({
    queryKey: [...PLAYBACK_HISTORY_KEY, filter, limit] as const,
    queryFn: async (): Promise<RecordingHistoryResponse> => {
      const res = await fetch(`/api/recordings/history?filter=${filter}&limit=${limit}`)
      if (res.status === 401 || res.status === 404) return { items: [], total: 0 }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    },
    staleTime: 30_000
  })
}

/** Audio track probe. Missing/failed media (422), probe failure (503) and old servers (404) yield no tracks. */
export function useRecordingTracks(recordingId: string, enabled = true) {
  return useQuery({
    queryKey: ['recording-tracks', recordingId] as const,
    queryFn: async (): Promise<RecordingTracksResponse> => {
      const res = await fetch(`/api/recordings/${encodeURIComponent(recordingId)}/tracks`)
      if (!res.ok) return { recordingId, tracks: [] }
      return res.json()
    },
    enabled,
    retry: false,
    staleTime: 5 * 60_000
  })
}

export function useUpdateRecordingPlayback() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ recordingId, body }: { recordingId: string; body: PatchRecordingPlayback }) => {
      const res = await patchRecordingPlayback(recordingId, body)
      if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`)
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['recordings'] })
  })
}

export function useDeleteRecordingPlayback() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (recordingId: string) => {
      const res = await fetch(`/api/recordings/${encodeURIComponent(recordingId)}/playback`, { method: 'DELETE' })
      if (!res.ok && res.status !== 204 && res.status !== 404) throw new Error(`HTTP ${res.status}`)
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['recordings'] })
  })
}

// ─── Sync ───────────────────────────────────────────────────────────────────

export interface PlaybackSyncOptions {
  recordingId: string
  /** The mounted <video> (state-backed callback ref), so listeners attach whenever it mounts. */
  video: HTMLVideoElement | null
  /** Changes whenever a new <video>/session is mounted (e.g. the stream sessionId). */
  sessionKey: string | undefined
  isChase: boolean
  /** While a deferred resume/audio-switch seek is outstanding, currentTime is not the real position. */
  seekPending: boolean
}

interface FlushOptions {
  force?: boolean
  ended?: boolean
  keepalive?: boolean
}

/**
 * Saves the resume position: every 10 s while playing, immediately on pause / seek / ended,
 * and with `keepalive` on page hide and unmount so the last position survives navigation.
 *
 * Positions are captured continuously into a snapshot (never read from a torn-down element),
 * written optimistically into the recording detail cache, and kept dirty for retry when the
 * PATCH fails.
 */
export function useRecordingPlaybackSync({
  recordingId,
  video,
  sessionKey,
  isChase,
  seekPending
}: PlaybackSyncOptions) {
  const qc = useQueryClient()
  const seekPendingRef = useRef(seekPending)
  seekPendingRef.current = seekPending

  useEffect(() => {
    if (!video || !sessionKey) return
    const tracker = createSyncTracker()
    let snapshot: PlaybackSnapshot | null = null
    const detailKey = ['recordings', recordingId] as const

    const capture = () => {
      if (seekPendingRef.current) return
      const pos = video.currentTime
      if (!isValidSnapshotPosition(pos)) return
      snapshot = { positionSec: pos, durationSec: effectiveVideoDuration(video.duration, video.seekable) }
    }

    const flush = (opts: FlushOptions = {}) => {
      const snap = snapshot
      if (!snap || (snap.positionSec < 1 && !opts.ended)) return
      if (!tracker.needsFlush(snap.positionSec, opts.force)) return
      tracker.markSending(snap.positionSec)
      const nowMs = Date.now()
      const body = buildPlaybackPatchBody({
        positionSec: snap.positionSec,
        durationSec: snap.durationSec,
        isChase,
        ended: opts.ended === true && !isChase,
        nowMs: nextClientUpdatedAtMs(recordingId, nowMs)
      })
      // Optimistic: an immediate revisit must resume from here, not from a 60 s-old cached detail.
      // Final flushes also abort an in-flight detail refetch that could land with the older position.
      if (opts.force) void qc.cancelQueries({ queryKey: detailKey, exact: true })
      qc.setQueryData<Recording>(detailKey, (old) =>
        old ? { ...old, playback: optimisticPlayback(recordingId, body, old.playback, nowMs) } : old
      )
      patchRecordingPlayback(recordingId, body, opts.keepalive === true)
        .then(async (res) => {
          tracker.markResult(snap.positionSec, isPlaybackSyncSettled(res))
          if (!res.ok) return
          const row = (await res.json().catch(() => null)) as RecordingPlayback | null
          // Reconcile only with the response of the newest write; older responses would roll back.
          if (row && body.clientUpdatedAtMs === latestClientUpdatedAtMs(recordingId)) {
            qc.setQueryData<Recording>(detailKey, (old) => (old ? { ...old, playback: row } : old))
          }
          if (opts.force) {
            void qc.invalidateQueries({ queryKey: PLAYBACK_HISTORY_KEY })
            void qc.invalidateQueries({ queryKey: ['recordings'], exact: true })
          }
        })
        .catch(() => tracker.markResult(snap.positionSec, false))
    }

    const timer = setInterval(() => {
      if (!video.paused && !video.seeking) {
        capture()
        flush()
      }
    }, PLAYBACK_SYNC_INTERVAL_MS)
    const onTimeUpdate = () => capture()
    const onPause = () => {
      capture()
      if (!video.ended) flush()
    }
    const onSeeked = () => {
      capture()
      flush()
    }
    const onEnded = () => {
      capture()
      flush({ force: true, ended: true })
    }
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush({ force: true, keepalive: true })
    }
    const onPageHide = () => flush({ force: true, keepalive: true })

    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('pause', onPause)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('ended', onEnded)
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      clearInterval(timer)
      video.removeEventListener('timeupdate', onTimeUpdate)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('ended', onEnded)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onPageHide)
      // Teardown flushes the snapshot: the element may already be detached and report 0.
      flush({ force: true, keepalive: true })
    }
  }, [recordingId, video, sessionKey, isChase, qc])
}

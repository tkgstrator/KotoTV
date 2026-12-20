import type { DualMonoMode, StartStreamResponse } from '@server/schemas/stream.dto'
import { useEffect, useRef, useState } from 'react'
import { api } from '@/api/client'
import type { StreamModeChoice } from '@/hooks/use-playback-prefs'

export type StreamStatus = 'idle' | 'starting' | 'ready' | 'error'

export interface StreamState {
  status: StreamStatus
  /** Request identity (source + audio + retry generation) this state belongs to. */
  key: string
  playlistUrl?: string
  sessionId?: string
  mode?: StreamModeChoice
  /** Phase 2: true when the server serves chase playback of an in-progress recording. */
  isChase?: boolean
  error?: Error
}

interface AudioSelection {
  /** Audio-relative track index (`-map 0:a:N`); 0 is the server default. */
  audioTrackIndex?: number
  dualMonoMode?: DualMonoMode
}

export type StreamSource =
  | ({
      type: 'live'
      channelId: string
      codec: 'avc' | 'hevc'
      quality: 'low' | 'mid' | 'high'
      mode?: StreamModeChoice
    } & AudioSelection)
  | ({ type: 'recording'; recordingId: string } & AudioSelection)

/** Only non-default audio fields are sent, so default requests stay byte-identical to Phase 1. */
function audioBody(src: AudioSelection): AudioSelection {
  const body: AudioSelection = {}
  if (src.audioTrackIndex !== undefined && src.audioTrackIndex !== 0) body.audioTrackIndex = src.audioTrackIndex
  if (src.dualMonoMode !== undefined && src.dualMonoMode !== 'both') body.dualMonoMode = src.dualMonoMode
  return body
}

function startRecordingStream(recordingId: string, audio: AudioSelection): Promise<Response> {
  // The route has no JSON validator (bodyless POST stays valid), so call it with fetch and
  // only attach a JSON body when a non-default audio selection is requested.
  const hasBody = Object.keys(audio).length > 0
  return fetch(`/api/streams/recording/${encodeURIComponent(recordingId)}`, {
    method: 'POST',
    ...(hasBody ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(audio) } : {})
  })
}

/**
 * Primitive key encoding the full request identity. A change here means a different
 * channel/codec/quality/audio combination (or an explicit retry) → a fresh session.
 */
export function streamRequestKey(source: StreamSource, retryGen = 0): string {
  const audioKey = `${source.audioTrackIndex ?? 0}:${source.dualMonoMode ?? 'both'}`
  const base =
    source.type === 'live'
      ? `live:${source.channelId}:${source.codec}:${source.quality}:${source.mode ?? 'hls'}:${audioKey}`
      : `recording:${source.recordingId}:${audioKey}`
  return `${base}#${retryGen}`
}

/**
 * State for `key`, or a synthetic `starting` state when the stored state belongs to an older request.
 * This hides a stale `ready` stream synchronously, in the very render the request key changes.
 */
export function stateForKey(state: StreamState, key: string): StreamState {
  return state.key === key ? state : { status: 'starting', key }
}

/**
 * Manages the HLS stream session lifecycle for a given source (live channel or recording).
 *
 * StrictMode-safe: sessionIdRef guards against the double-invocation of the
 * effect in development. In production there is only one mount, so it is a no-op.
 *
 * The DELETE call on cleanup uses raw fetch rather than the RPC client because
 * the cleanup runs when the component unmounts — at that point, React has already
 * torn down the component tree and a mutation promise would never settle cleanly.
 *
 * `retryGen` is part of the request key, so bumping it re-acquires a session for the same source.
 */
export function useStream(source: StreamSource, retryGen = 0): StreamState {
  const key = streamRequestKey(source, retryGen)
  const [state, setState] = useState<StreamState>({ status: 'idle', key })
  const sessionIdRef = useRef<string | null>(null)
  // Snapshot avoids capturing a stale source object inside the async closure
  // while keeping the effect dep list to a single stable primitive.
  const sourceRef = useRef<StreamSource>(source)
  sourceRef.current = source
  const keyRef = useRef(key)
  keyRef.current = key

  useEffect(() => {
    const src = sourceRef.current
    const requestKey = key
    let cancelled = false
    // Responses for a request key that is no longer current are discarded (and their session released).
    const isStale = () => cancelled || keyRef.current !== requestKey
    setState({ status: 'starting', key: requestKey })

    ;(async () => {
      try {
        let res: Response
        if (src.type === 'live') {
          res = await api.api.streams.live[':channelId'].$post({
            param: { channelId: src.channelId },
            json: { codec: src.codec, quality: src.quality, mode: src.mode ?? 'hls', ...audioBody(src) }
          })
        } else {
          res = await startRecordingStream(src.recordingId, audioBody(src))
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = (await res.json()) as StartStreamResponse
        if (isStale()) {
          fetch(`/api/streams/${data.sessionId}`, { method: 'DELETE' }).catch(() => {})
          return
        }
        sessionIdRef.current = data.sessionId
        setState({
          status: 'ready',
          key: requestKey,
          playlistUrl: data.playlistUrl,
          sessionId: data.sessionId,
          mode: src.type === 'live' ? (src.mode ?? 'hls') : 'hls',
          isChase: data.isChase === true
        })
      } catch (err) {
        if (isStale()) return
        setState({ status: 'error', key: requestKey, error: err instanceof Error ? err : new Error(String(err)) })
      }
    })()

    return () => {
      cancelled = true
      const sid = sessionIdRef.current
      sessionIdRef.current = null
      if (sid) {
        fetch(`/api/streams/${sid}`, { method: 'DELETE' }).catch(() => {})
      }
    }
  }, [key])

  return stateForKey(state, key)
}

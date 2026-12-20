import type { CreateRecordingSchedule, RecordingEvent, RecordingListResponse } from '@server/schemas/recording.dto'
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { toast } from 'sonner'
import { api } from '@/api/client'
import { ENCODE_JOBS_KEY } from '@/hooks/use-encode-jobs'
import { createTrailingTimer, type TrailingTimer } from '@/lib/trailing-timer'
import type { EncodeJobListResponse } from '@/types/encode-profile'

export const RECORDINGS_KEY = ['recordings'] as const

export function useRecording(id: string) {
  return useQuery({
    queryKey: ['recordings', id] as const,
    queryFn: async () => {
      const res = await api.api.recordings[':id'].$get({ param: { id } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    },
    staleTime: 60_000
  })
}

export function useRecordings() {
  return useQuery({
    queryKey: RECORDINGS_KEY,
    queryFn: async () => {
      const res = await api.api.recordings.$get()
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    },
    staleTime: 60_000
  })
}

export function useCreateRecording() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (body: CreateRecordingSchedule) => {
      const res = await api.api.recordings.$post({ json: body })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: { message: `HTTP ${res.status}` } }))
        const msg = (err as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`
        throw new Error(msg)
      }
      return res.json()
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY })
      toast.success('録画を予約しました')
    },
    onError: (err: Error) => {
      toast.error(`予約失敗: ${err.message}`)
    }
  })
}

export function useDeleteRecording() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (scheduleId: string) => {
      const res = await api.api.recordings[':scheduleId'].$delete({ param: { scheduleId } })
      if (!res.ok && res.status !== 204) {
        const err = await res.json().catch(() => ({ error: { message: `HTTP ${res.status}` } }))
        const msg = (err as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`
        throw new Error(msg)
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY })
      toast.success('予約を削除しました')
    },
    onError: (err: Error) => {
      toast.error(`削除失敗: ${err.message}`)
    }
  })
}

export function useRecordingEvents() {
  const queryClient = useQueryClient()

  useEffect(() => {
    let es: EventSource | null = null
    let retryTimeout: ReturnType<typeof setTimeout> | null = null
    let destroyed = false
    // Progress ticks for jobs missing from the cache (e.g. a new job) coalesce into one trailing refetch.
    const encodeRefetch = createTrailingTimer(
      () => void queryClient.invalidateQueries({ queryKey: ENCODE_JOBS_KEY }),
      ENCODE_REFETCH_DEBOUNCE_MS
    )

    function connect() {
      if (destroyed) return
      es = new EventSource('/api/recordings/events')

      es.onmessage = (ev: MessageEvent) => {
        let data: Partial<RecordingEvent> & { programTitle?: string }
        try {
          data = JSON.parse(ev.data)
        } catch {
          // non-JSON event data is fine — just refresh recordings
          queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY })
          return
        }
        handleRecordingEvent(queryClient, data, encodeRefetch)
      }

      es.onerror = () => {
        es?.close()
        es = null
        if (!destroyed) {
          retryTimeout = setTimeout(connect, 5_000)
        }
      }
    }

    connect()

    return () => {
      destroyed = true
      if (retryTimeout) clearTimeout(retryTimeout)
      encodeRefetch.cancel()
      es?.close()
    }
  }, [queryClient])
}

export const ENCODE_REFETCH_DEBOUNCE_MS = 500

type EncodeJobEvent = Extract<RecordingEvent, { type: 'encode-job-updated' }>

/** Whether an encode event can only be reflected by refetching the job list. */
export function encodeEventNeedsRefetch(ev: Pick<EncodeJobEvent, 'status'>, patched: boolean): boolean {
  const terminal = ev.status === 'completed' || ev.status === 'failed' || ev.status === 'cancelled'
  return !patched || terminal
}

/**
 * Encode progress ticks patch the cached job in place; new (unknown) or terminal jobs schedule a
 * single debounced refetch instead of one per tick.
 */
function patchEncodeJob(qc: QueryClient, ev: EncodeJobEvent, refetch: TrailingTimer) {
  let patched = false
  qc.setQueriesData<EncodeJobListResponse>({ queryKey: ENCODE_JOBS_KEY }, (old) => {
    if (!old) return old
    const idx = old.jobs.findIndex((j) => j.id === ev.jobId)
    const current = old.jobs[idx]
    if (!current) return old
    patched = true
    const jobs = [...old.jobs]
    jobs[idx] = { ...current, status: ev.status, progress: ev.progress }
    return { ...old, jobs }
  })
  if (encodeEventNeedsRefetch(ev, patched)) refetch.schedule()
  if (ev.status === 'completed') qc.invalidateQueries({ queryKey: RECORDINGS_KEY })
}

function handleRecordingEvent(
  qc: QueryClient,
  data: Partial<RecordingEvent> & { programTitle?: string },
  encodeRefetch: TrailingTimer
) {
  switch (data.type) {
    case 'encode-job-updated':
      patchEncodeJob(qc, data as EncodeJobEvent, encodeRefetch)
      return
    case 'recording-deleted': {
      const { recordingId } = data as Extract<RecordingEvent, { type: 'recording-deleted' }>
      qc.setQueryData<RecordingListResponse>(RECORDINGS_KEY, (old) =>
        old ? { ...old, recordings: old.recordings.filter((r) => r.id !== recordingId) } : old
      )
      qc.removeQueries({ queryKey: ['recordings', recordingId], exact: true })
      qc.invalidateQueries({ queryKey: RECORDINGS_KEY })
      return
    }
    case 'rule-matched':
      toast.info(`新しいルール予約: ${data.programTitle ?? ''}`)
      qc.invalidateQueries({ queryKey: ['rules'] })
      qc.invalidateQueries({ queryKey: RECORDINGS_KEY })
      return
    default:
      // status-changed / thumbnail-ready / schedule-updated / recording-updated / epg-synced
      qc.invalidateQueries({ queryKey: RECORDINGS_KEY })
  }
}

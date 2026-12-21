import type {
  CreateRecordingSchedule,
  RecordingEvent,
  RecordingListResponse,
  RecordingTracksResponse
} from '@server/schemas/recording.dto'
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
    // A deleted recording stays deleted: surface the 404 immediately instead of backing off.
    retry: (failureCount, err) => failureCount < 3 && !(err instanceof Error && err.message === 'HTTP 404'),
    staleTime: 60_000
  })
}

export const RECORDINGS_PAGE_SIZE = 200
/** Safety cap so a misbehaving server can never keep the pager looping forever. */
export const RECORDINGS_MAX_PAGES = 50

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  return Array.from(new Map(items.map((item) => [item.id, item])).values())
}

/**
 * Walks `GET /api/recordings` page by page (schedules and recordings share one `limit`/`offset`)
 * until neither list fills a page, so old history can never hide upcoming reservations.
 * Rows that shift between pages while paginating are de-duplicated by `id`.
 */
export async function fetchAllRecordings(
  fetchPage: (offset: number, limit: number) => Promise<RecordingListResponse>,
  { limit = RECORDINGS_PAGE_SIZE, maxPages = RECORDINGS_MAX_PAGES } = {}
): Promise<RecordingListResponse> {
  const schedules: RecordingListResponse['schedules'] = []
  const recordings: RecordingListResponse['recordings'] = []
  for (let page = 0; page < maxPages; page += 1) {
    const res = await fetchPage(page * limit, limit)
    schedules.push(...res.schedules)
    recordings.push(...res.recordings)
    if (res.schedules.length < limit && res.recordings.length < limit) break
  }
  return { schedules: dedupeById(schedules), recordings: dedupeById(recordings) }
}

export function useRecordings() {
  return useQuery({
    queryKey: RECORDINGS_KEY,
    queryFn: () =>
      fetchAllRecordings(async (offset, limit) => {
        const res = await api.api.recordings.$get({
          query: { limit: String(limit), offset: String(offset), includePlayback: 'false' }
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json()
      }),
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

/** Audio track probe (`ffprobe`). Missing/failed media and old servers yield an empty track list. */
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

async function readErrorMessage(res: Response): Promise<string> {
  const err = await res.json().catch(() => null)
  return (err as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${res.status}`
}

/** `PATCH /api/recordings/:id` — toggle the `protected` flag. */
export function useToggleRecordingProtected() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, protected: next }: { id: string; protected: boolean }) => {
      const res = await fetch(`/api/recordings/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protected: next })
      })
      if (!res.ok) throw new Error(await readErrorMessage(res))
      return next
    },
    onSuccess: (next) => {
      queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY })
      toast.success(next ? '録画を保護しました' : '録画の保護を解除しました')
    },
    onError: (err: Error) => {
      toast.error(`保護の更新に失敗: ${err.message}`)
    }
  })
}

/** `DELETE /api/recordings/:id[?force=true]` — deletes the recording file; `force` is admin-only for protected media. */
export function useDeleteRecordingFile() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, force = false }: { id: string; force?: boolean }) => {
      const res = await fetch(`/api/recordings/${encodeURIComponent(id)}${force ? '?force=true' : ''}`, {
        method: 'DELETE'
      })
      if (res.status === 409) throw new Error('保護されている、または録画中のため削除できません')
      if (!res.ok && res.status !== 204) throw new Error(await readErrorMessage(res))
    },
    onSuccess: (_data, { id }) => {
      queryClient.removeQueries({ queryKey: ['recordings', id], exact: true })
      queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY })
      toast.success('録画を削除しました')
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
    let hadError = false
    // Progress ticks for jobs missing from the cache (e.g. a new job) coalesce into one trailing refetch.
    const encodeRefetch = createTrailingTimer(
      () => void queryClient.invalidateQueries({ queryKey: ENCODE_JOBS_KEY }),
      ENCODE_REFETCH_DEBOUNCE_MS
    )

    function connect() {
      if (destroyed) return
      es = new EventSource('/api/recordings/events')

      es.onopen = () => {
        // Events emitted while disconnected are lost: resync the lists after a reconnect.
        if (!hadError) return
        hadError = false
        queryClient.invalidateQueries({ queryKey: RECORDINGS_KEY })
        queryClient.invalidateQueries({ queryKey: ENCODE_JOBS_KEY })
      }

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
        hadError = true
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
  if (ev.status === 'completed') {
    qc.invalidateQueries({ queryKey: RECORDINGS_KEY })
    // The transcode swapped the media file: refresh the inspector's recording and audio tracks.
    invalidateRecordingDetail(qc, ev.recordingId)
  }
}

/** Refreshes the single-recording query and its ffprobe tracks (does not touch the list). */
function invalidateRecordingDetail(qc: QueryClient, recordingId: string) {
  qc.invalidateQueries({ queryKey: ['recordings', recordingId], exact: true })
  qc.invalidateQueries({ queryKey: ['recording-tracks', recordingId] })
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
      // Keep the detail query mounted: an open inspector refetches, gets a 404 and shows the deleted state.
      invalidateRecordingDetail(qc, recordingId)
      qc.invalidateQueries({ queryKey: RECORDINGS_KEY })
      qc.invalidateQueries({ queryKey: ENCODE_JOBS_KEY })
      return
    }
    case 'recording-updated': {
      const { recordingId } = data as Extract<RecordingEvent, { type: 'recording-updated' }>
      invalidateRecordingDetail(qc, recordingId)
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

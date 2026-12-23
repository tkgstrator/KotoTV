import type { EncodeJobListQuery } from '@server/schemas/encode-profile.dto'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { toast } from 'sonner'
import { useAuthStatus } from '@/hooks/use-auth'
import type { CreateEncodeJob, EncodeJob, EncodeJobListResponse, EncodeJobStatus } from '@/types/encode-profile'

export const ENCODE_JOBS_KEY = ['encode-jobs'] as const

const EMPTY_JOBS: EncodeJobListResponse = { jobs: [], total: 0 }

export const ACTIVE_ENCODE_STATUSES: readonly EncodeJobStatus[] = ['pending', 'running']
export const TERMINAL_ENCODE_STATUSES: readonly EncodeJobStatus[] = ['completed', 'failed', 'cancelled']

export function isActiveEncodeStatus(status: EncodeJobStatus): boolean {
  return ACTIVE_ENCODE_STATUSES.includes(status)
}

async function errorMessage(res: Response): Promise<string> {
  const err = await res.json().catch(() => null)
  return (err as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${res.status}`
}

type EncodeJobsParams = Partial<Pick<EncodeJobListQuery, 'status' | 'recordingId' | 'limit' | 'offset'>>

function toQueryString(params: EncodeJobsParams): string {
  const qs = new URLSearchParams()
  if (params.status) qs.set('status', params.status)
  if (params.recordingId) qs.set('recordingId', params.recordingId)
  if (params.limit !== undefined) qs.set('limit', String(params.limit))
  if (params.offset !== undefined) qs.set('offset', String(params.offset))
  const s = qs.toString()
  return s ? `?${s}` : ''
}

/** Cache scope for per-account data: the signed-in user id, or `'anon'` when unauthenticated / auth disabled. */
export function authScope(status: { authenticated: boolean; user: { id: string } | null } | undefined): string {
  return status?.authenticated && status.user ? status.user.id : 'anon'
}

export function encodeJobsQueryKey(scope: string, params: EncodeJobsParams) {
  return [...ENCODE_JOBS_KEY, scope, params] as const
}

/** Encode job list. A 404 (pre-Phase-2 server) degrades to an empty list instead of an error state. */
export function useEncodeJobs(params: EncodeJobsParams = {}) {
  const { data: status, isPending: authPending } = useAuthStatus()
  const scope = authScope(status)
  return useQuery({
    // Scoped by account so a cached list is never shown to a different signed-in user.
    queryKey: encodeJobsQueryKey(scope, params),
    enabled: !authPending,
    queryFn: async (): Promise<EncodeJobListResponse> => {
      const res = await fetch(`/api/encode-jobs${toQueryString(params)}`)
      if (res.status === 404) return EMPTY_JOBS
      if (!res.ok) throw new Error(await errorMessage(res))
      return res.json()
    },
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    // SSE patches progress in place; this is only a safety net for a dropped event stream.
    refetchInterval: (query) => (query.state.data?.jobs.some((j) => isActiveEncodeStatus(j.status)) ? 30_000 : false)
  })
}

/** Merges job lists by id, keeping the most recently updated copy of each job. */
export function mergeEncodeJobs(...lists: readonly (readonly EncodeJob[] | undefined)[]): EncodeJob[] {
  const byId = new Map<string, EncodeJob>()
  for (const list of lists) {
    for (const job of list ?? []) {
      const prev = byId.get(job.id)
      if (!prev || job.updatedAt >= prev.updatedAt) byId.set(job.id, job)
    }
  }
  return [...byId.values()]
}

const ACTIVE_LIMIT = 200
const RECENT_LIMIT = 200

/**
 * Encode queue view: active (`pending` / `running`) jobs are fetched on their own so they never
 * fall out of the window behind older finished jobs, then merged with the most recent jobs.
 */
export function useEncodeQueue() {
  const pending = useEncodeJobs({ status: 'pending', limit: ACTIVE_LIMIT })
  const running = useEncodeJobs({ status: 'running', limit: ACTIVE_LIMIT })
  const recent = useEncodeJobs({ limit: RECENT_LIMIT })
  const queries = [pending, running, recent]
  const jobs = useMemo(
    () => mergeEncodeJobs(running.data?.jobs, pending.data?.jobs, recent.data?.jobs),
    [running.data, pending.data, recent.data]
  )
  return {
    jobs,
    isPending: queries.some((q) => q.isPending),
    isError: queries.some((q) => q.isError)
  }
}

export function useTriggerEncode() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ recordingId, body }: { recordingId: string; body: CreateEncodeJob }): Promise<EncodeJob> => {
      const hasBody = body.profileId !== undefined || body.deleteOriginal !== undefined || body.timing !== undefined
      // The route has no JSON validator so a bodyless POST (server default profile) stays valid.
      const res = await fetch(`/api/recordings/${encodeURIComponent(recordingId)}/encode`, {
        method: 'POST',
        ...(hasBody ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
      })
      if (res.status === 409) throw new Error('この録画はすでにエンコード待ちか、まだ録画が完了していません')
      if (!res.ok) throw new Error(await errorMessage(res))
      return res.json()
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ENCODE_JOBS_KEY })
      toast.success('エンコードを開始しました')
    },
    onError: (err: Error) => {
      toast.error(`エンコード開始失敗: ${err.message}`)
    }
  })
}

export function useCancelEncodeJob() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (jobId: string) => {
      const res = await fetch(`/api/encode-jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' })
      if (res.status === 409) throw new Error('ジョブはすでに終了しています')
      if (!res.ok && res.status !== 204) throw new Error(await errorMessage(res))
    },
    onSuccess: () => {
      toast.success('ジョブをキャンセルしました')
    },
    onError: (err: Error) => {
      toast.error(`キャンセル失敗: ${err.message}`)
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ENCODE_JOBS_KEY })
  })
}

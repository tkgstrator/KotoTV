import type { EncodeSettingsResponse } from '@server/schemas/encode-settings.dto'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/api/client'

export const ENCODE_SETTINGS_KEY = ['encode-settings'] as const

export type EncodeSettings = EncodeSettingsResponse

const POLL_ACTIVE_MS = 5_000
const POLL_IDLE_MS = 15_000

async function errorMessage(res: Response): Promise<string> {
  const err = await res.json().catch(() => null)
  return (err as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${res.status}`
}

/** Admin-only: current max concurrent encodes plus the live running count. */
export function useEncodeSettings() {
  return useQuery<EncodeSettings>({
    queryKey: ENCODE_SETTINGS_KEY,
    staleTime: 10_000,
    // Poll faster while encodes are running so `現在 N 件実行中` stays live.
    refetchInterval: (query) => ((query.state.data?.runningCount ?? 0) > 0 ? POLL_ACTIVE_MS : POLL_IDLE_MS),
    queryFn: async () => {
      const res = await api.api['encode-settings'].$get()
      if (!res.ok) throw new Error(await errorMessage(res))
      return (await res.json()) as EncodeSettings
    }
  })
}

export function useUpdateEncodeSettings() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (concurrency: number) => {
      const res = await api.api['encode-settings'].$patch({ json: { concurrency } })
      if (!res.ok) throw new Error(await errorMessage(res))
      return (await res.json()) as EncodeSettings
    },
    onSuccess: (data) => {
      // A late response must not recreate a cache entry removed by logout / account switch.
      if (qc.getQueryData(ENCODE_SETTINGS_KEY) === undefined) return
      qc.setQueryData(ENCODE_SETTINGS_KEY, data)
      void qc.invalidateQueries({ queryKey: ENCODE_SETTINGS_KEY })
    }
  })
}

import type { HealthLogsResponse, HealthResponse } from '@server/schemas/health.dto'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/api/client'

export type { HealthLogsResponse, HealthResponse }

export type Subsystem = 'mirakc' | 'postgres' | 'ffmpeg' | 'tuners'

/**
 * `GET /api/health` is admin-only when auth is enforced; pass `enabled = false`
 * for member sessions so the dashboard never fires a request that will 403.
 */
export function useHealth(enabled = true) {
  return useQuery<HealthResponse>({
    queryKey: ['health'],
    enabled,
    queryFn: async () => {
      const res = await api.api.health.$get()
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json() as Promise<HealthResponse>
    },
    staleTime: 10_000,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false
  })
}

export function useHealthLogs(subsystem: Subsystem | undefined) {
  return useQuery<HealthLogsResponse>({
    queryKey: ['health', 'logs', subsystem],
    enabled: subsystem !== undefined,
    queryFn: async () => {
      if (!subsystem) throw new Error('subsystem required')
      const res = await api.api.health.logs.$get({ query: { subsystem } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json() as Promise<HealthLogsResponse>
    },
    staleTime: 5_000
  })
}

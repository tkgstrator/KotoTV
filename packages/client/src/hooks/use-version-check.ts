import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

const VERSION_KEY = 'kototv_version'

type UpdateState = 'idle' | 'preparing' | 'ready'

async function fetchServerVersion(): Promise<string> {
  const res = await fetch('/api/version')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const { version } = (await res.json()) as { version: string }
  return version
}

/** Live server build version (`GET /api/version`), shown on Settings > サーバー情報. */
export function useServerVersion() {
  return useQuery({
    queryKey: ['version'] as const,
    queryFn: fetchServerVersion,
    staleTime: 5 * 60_000,
    retry: 1
  })
}

/**
 * Compares the server version with the one this browser last saw so a deployed
 * update can prompt a cache purge + reload. Production only.
 */
export function useVersionCheck() {
  const [hasUpdate, setHasUpdate] = useState(false)
  const [state, setState] = useState<UpdateState>('idle')

  useEffect(() => {
    if (import.meta.env.DEV) return

    const check = async () => {
      try {
        const version = await fetchServerVersion()
        const stored = localStorage.getItem(VERSION_KEY)
        if (!stored) {
          localStorage.setItem(VERSION_KEY, version)
          return
        }
        if (stored !== version) setHasUpdate(true)
      } catch {
        // Offline or API down — silent
      }
    }
    void check()
  }, [])

  const prepare = async () => {
    setState('preparing')
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration()
        if (reg) await reg.update()
      }
      // Cache Storage is unavailable on insecure origins (plain-HTTP LAN) and some private modes.
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys()
        await Promise.all(keys.map((k) => caches.delete(k)))
      }
      try {
        localStorage.removeItem(VERSION_KEY)
      } catch {
        // Storage blocked — the reload still picks up the new build.
      }
      await new Promise((r) => setTimeout(r, 2000))
      setState('ready')
    } catch {
      // Back to a retryable state instead of spinning forever.
      setState('idle')
      toast.error('更新の準備に失敗しました。もう一度お試しください')
    }
  }

  const reload = () => window.location.reload()

  return { hasUpdate, state, prepare, reload }
}

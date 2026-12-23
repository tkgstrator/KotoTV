import type { QueryClient } from '@tanstack/react-query'
import { createRootRouteWithContext, Link, Outlet } from '@tanstack/react-router'
import { Compass } from 'lucide-react'
import { AuthGate } from '@/components/auth/auth-gate'
import { AppShell } from '@/components/shell/app-shell'
import { Button } from '@/components/ui/button'

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: RootLayout,
  notFoundComponent: NotFound
})

function RootLayout() {
  return (
    <AuthGate>
      <AppShell>
        <Outlet />
      </AppShell>
    </AuthGate>
  )
}

// Stale bookmarks to the removed viewer routes (/epg, /live/*) land here.
function NotFound() {
  return (
    <div className='flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center'>
      <Compass aria-hidden='true' className='size-8 text-muted-foreground' />
      <p className='font-mono text-footnote font-semibold tracking-[0.12em] text-muted-foreground tabular-nums'>404</p>
      <h1 className='text-title3 font-bold text-foreground'>ページが見つかりません</h1>
      <p className='max-w-sm text-subheadline text-muted-foreground'>
        ライブ視聴・番組表・プレイヤーはネイティブアプリへ移行しました。Web は管理コンソール専用です。
      </p>
      <Button asChild size='sm' className='mt-2'>
        <Link to='/'>ダッシュボードへ戻る</Link>
      </Button>
    </div>
  )
}

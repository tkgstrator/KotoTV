/**
 * AppShell wraps every route with the admin console chrome:
 *   - TopBar (global, full-width, 56 px): sidebar trigger, KotoTV wordmark +
 *     ADMIN chip, quick theme toggle and the signed-in user pill.
 *   - Desktop (md+): shadcn `Sidebar` on the left (240 px expanded / 64 px
 *     icon rail) starts below the TopBar, separated by a 1 px hairline.
 *     The open/collapsed preference persists across every route.
 *   - Mobile: the same `SidebarTrigger` opens the built-in Sheet drawer (full
 *     route list), and `MobileTabs` pins the 5 primary routes to the bottom.
 * Every page scrolls inside `SidebarInset`; there are no playback routes
 * that need a clamped viewport any more.
 */
import { useState } from 'react'
import { AppSidebar, MobileTabs } from '@/components/shell/nav-bar'
import { TopBar } from '@/components/shell/top-bar'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'

interface AppShellProps {
  children: React.ReactNode
}

export function AppShell({ children }: AppShellProps) {
  const [open, setOpen] = useState(true)

  return (
    <SidebarProvider
      open={open}
      onOpenChange={setOpen}
      style={
        {
          '--sidebar-width': '240px',
          '--sidebar-width-icon': '64px',
          // Single canvas color for chrome and content; the hairline border
          // alone separates the sidebar from the page.
          '--sidebar': 'var(--background)',
          '--sidebar-foreground': 'var(--foreground)',
          '--sidebar-border': 'var(--border)',
          '--sidebar-accent': 'var(--muted)',
          '--sidebar-accent-foreground': 'var(--foreground)'
        } as React.CSSProperties
      }
      className='flex min-h-screen flex-col bg-background text-foreground md:h-screen md:min-h-0'
    >
      <TopBar />
      <div className='flex flex-1 md:min-h-0'>
        <AppSidebar />
        <SidebarInset
          id='main-content'
          className='flex min-h-0 flex-1 flex-col overflow-y-auto bg-background pb-[var(--mobile-nav-h)] md:min-w-0 md:pb-0'
        >
          {children}
        </SidebarInset>
      </div>
      <MobileTabs />
    </SidebarProvider>
  )
}

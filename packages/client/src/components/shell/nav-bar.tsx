/**
 * Two nav surfaces exported from one file:
 *   - `AppSidebar`: desktop left sidebar (`collapsible="icon"` keeps a 64 px
 *     icon rail when collapsed) grouped into 4 admin sections — 概要 /
 *     録画管理 / アクセス管理 / システム. On mobile the same component renders
 *     inside the shadcn Sheet drawer, giving access to every route.
 *   - `MobileTabs`: bottom-fixed 5-tab bar for the primary routes on mobile.
 * Active-route detection uses longest-prefix matching; detail routes such as
 * `/recordings/$id` fall back to 録画一覧 (`/recordings/completed`).
 */
import { Link, useRouterState } from '@tanstack/react-router'
import type { LucideIcon } from 'lucide-react'
import {
  Archive,
  CalendarClock,
  FileVideo,
  LayoutDashboard,
  ListFilter,
  Settings as SettingsIcon,
  Users
} from 'lucide-react'
import { StatusChip } from '@/components/shared/status-chip'
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar
} from '@/components/ui/sidebar'
import { cn } from '@/lib/utils'

interface NavItem {
  to: string
  label: string
  Icon: LucideIcon
}

interface NavGroup {
  label: string
  items: readonly NavItem[]
}

const DASHBOARD: NavItem = { to: '/', label: 'ダッシュボード', Icon: LayoutDashboard }
const RECORDINGS: NavItem = { to: '/recordings/completed', label: '録画一覧', Icon: Archive }
const RESERVATIONS: NavItem = { to: '/recordings/reservations', label: '録画予約', Icon: CalendarClock }
const RULES: NavItem = { to: '/recordings/rules', label: '自動録画ルール', Icon: ListFilter }
const ENCODING: NavItem = { to: '/recordings/encoding', label: 'エンコードキュー', Icon: FileVideo }
const USERS: NavItem = { to: '/users', label: 'ユーザー管理', Icon: Users }
const SETTINGS: NavItem = { to: '/settings', label: 'システム設定', Icon: SettingsIcon }

const NAV_GROUPS: readonly NavGroup[] = [
  { label: '概要', items: [DASHBOARD] },
  { label: '録画管理', items: [RECORDINGS, RESERVATIONS, RULES, ENCODING] },
  { label: 'アクセス管理', items: [USERS] },
  { label: 'システム', items: [SETTINGS] }
]

const ALL_ITEMS: readonly NavItem[] = NAV_GROUPS.flatMap((g) => g.items)

interface MobileTab {
  item: NavItem
  label: string
}

const MOBILE_TABS: readonly MobileTab[] = [
  { item: DASHBOARD, label: 'ホーム' },
  { item: RECORDINGS, label: '録画' },
  { item: RESERVATIONS, label: '予約' },
  { item: USERS, label: 'ユーザー' },
  { item: SETTINGS, label: '設定' }
]

/** Resolves the nav target that should be highlighted for `path`. */
export function activeNavTarget(path: string): string | null {
  if (path === '/') return DASHBOARD.to
  const matches = (route: string) => path === route || path.startsWith(`${route}/`)
  let best: NavItem | null = null
  for (const item of ALL_ITEMS) {
    if (item.to === '/' || !matches(item.to)) continue
    if (!best || item.to.length > best.to.length) best = item
  }
  if (best) return best.to
  // `/recordings/$id` (inspector) and legacy `/recordings/*` redirects belong to 録画一覧.
  if (matches('/recordings')) return RECORDINGS.to
  return null
}

function useActiveTarget(): string | null {
  const { location } = useRouterState()
  return activeNavTarget(location.pathname)
}

// TanStack Router typechecks `to` against the route tree; items come from the
// static arrays above, so this cast is safe at runtime.
function linkProps(to: string) {
  return { to } as React.ComponentProps<typeof Link>
}

// Rail math: 64 px rail = px-3 container (12) + 40 px button + 12. The 18 px
// icon sits at an 11 px inset so its center lines up with the TopBar trigger.
const MENU_BUTTON_CLS =
  'h-10 gap-3 px-[11px] text-subheadline font-medium [&>svg]:size-[18px] data-[active=true]:font-semibold data-[active=true]:text-primary group-data-[collapsible=icon]:size-10! group-data-[collapsible=icon]:p-[11px]!'

export function AppSidebar() {
  const active = useActiveTarget()
  const { isMobile, setOpenMobile } = useSidebar()

  return (
    // top-14 + matching height lift the fixed desktop container below the
    // 56 px TopBar; the 1 px border-r is the only separation from the page.
    <Sidebar collapsible='icon' className='top-14 h-[calc(100svh-3.5rem)]! border-r border-border'>
      {isMobile && (
        <SidebarHeader className='h-14 flex-row items-center gap-2 border-b border-border px-4'>
          <span className='text-[1.0625rem] font-black tracking-tight text-foreground'>KotoTV</span>
          <StatusChip variant='muted' size='sm'>
            ADMIN
          </StatusChip>
        </SidebarHeader>
      )}
      <SidebarContent className='gap-0 py-2'>
        {NAV_GROUPS.map((group) => (
          <SidebarGroup key={group.label} className='px-3 py-1.5'>
            <SidebarGroupLabel className='h-7 px-[11px] text-caption font-semibold uppercase tracking-[0.08em] text-muted-foreground'>
              {group.label}
            </SidebarGroupLabel>
            <SidebarMenu>
              {group.items.map((item) => (
                <SidebarMenuItem key={item.to}>
                  <SidebarMenuButton
                    asChild
                    isActive={active === item.to}
                    tooltip={item.label}
                    className={MENU_BUTTON_CLS}
                  >
                    <Link {...linkProps(item.to)} onClick={() => isMobile && setOpenMobile(false)}>
                      <item.Icon aria-hidden='true' />
                      <span>{item.label}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>
        ))}
      </SidebarContent>
    </Sidebar>
  )
}

export function MobileTabs() {
  const active = useActiveTarget()

  return (
    <nav
      aria-label='モバイルナビゲーション'
      className='fixed right-0 bottom-0 left-0 z-[60] flex h-[var(--mobile-nav-h)] shrink-0 border-t border-border bg-background md:hidden'
    >
      {MOBILE_TABS.map(({ item, label }) => {
        const isActive = active === item.to
        return (
          <Link
            key={item.to}
            {...linkProps(item.to)}
            className={cn(
              'relative flex min-w-0 flex-1 flex-col items-center justify-center gap-1 text-caption font-semibold text-muted-foreground no-underline transition-colors',
              'focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              isActive && 'text-primary'
            )}
            aria-current={isActive ? 'page' : undefined}
          >
            {isActive && <span aria-hidden='true' className='absolute top-0 right-1/4 left-1/4 h-0.5 bg-primary' />}
            <item.Icon aria-hidden='true' className='size-5' />
            <span className='truncate'>{label}</span>
          </Link>
        )
      })}
    </nav>
  )
}

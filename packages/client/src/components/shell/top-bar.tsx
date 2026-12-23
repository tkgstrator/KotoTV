/**
 * Global 56 px admin masthead:
 *   - Left: `SidebarTrigger` (desktop collapses the icon rail, mobile opens
 *     the Sheet drawer) + KotoTV wordmark + restrained ADMIN chip.
 *   - Right: quick light/dark toggle + signed-in user pill linking to /users.
 * `pl-3` puts the trigger's center at 32 px so it lines up with the sidebar
 * icon column in both expanded and rail modes.
 */
import { Link } from '@tanstack/react-router'
import { Moon, Sun } from 'lucide-react'
import { KotoTVIcon } from '@/components/shared/kototv-icon'
import { StatusChip } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'
import { SidebarTrigger } from '@/components/ui/sidebar'
import { useAuthStatus } from '@/hooks/use-auth'
import { useTheme } from '@/hooks/use-theme'

function ThemeToggle() {
  const { resolved, setTheme } = useTheme()
  const isDark = resolved === 'dark'
  const label = isDark ? 'ライトテーマに切り替え' : 'ダークテーマに切り替え'
  return (
    <Button
      variant='ghost'
      size='icon'
      aria-label={label}
      title={label}
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      className='size-9 text-muted-foreground hover:text-foreground'
    >
      {isDark ? <Sun className='size-[18px]' /> : <Moon className='size-[18px]' />}
    </Button>
  )
}

function UserPill() {
  const { data: status } = useAuthStatus()
  const user = status?.authenticated ? status.user : null
  if (!user) return null
  const initial = user.displayName.trim().charAt(0).toUpperCase() || user.username.charAt(0).toUpperCase()

  return (
    <Link
      to='/users'
      className='flex h-9 max-w-[220px] items-center gap-2 rounded-full border border-border py-1 pr-3 pl-1 text-subheadline transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
      aria-label={`${user.displayName} のアカウント`}
    >
      <span
        aria-hidden='true'
        className='flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/12 text-footnote font-bold text-primary'
      >
        {initial}
      </span>
      <span className='hidden min-w-0 truncate font-medium text-foreground sm:inline'>{user.displayName}</span>
      <StatusChip variant={user.role === 'admin' ? 'info' : 'muted'} size='sm' className='hidden sm:inline-flex'>
        {user.role === 'admin' ? 'ADMIN' : 'MEMBER'}
      </StatusChip>
    </Link>
  )
}

export function TopBar() {
  return (
    <header className='sticky top-0 z-30 flex h-14 shrink-0 items-center gap-3 border-b border-border bg-background pr-4 pl-3'>
      <SidebarTrigger className='size-10 text-muted-foreground hover:text-foreground [&_svg]:size-[18px]!' />
      <Link
        to='/'
        className='flex items-center gap-2 rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
      >
        <KotoTVIcon variant='tile' className='size-7 shrink-0' />
        <span className='text-[1.125rem] font-black tracking-tight text-foreground'>KotoTV</span>
        <StatusChip variant='muted' size='sm'>
          ADMIN
        </StatusChip>
      </Link>
      <div className='flex-1' />
      <div className='flex items-center gap-2'>
        <ThemeToggle />
        <UserPill />
      </div>
    </header>
  )
}

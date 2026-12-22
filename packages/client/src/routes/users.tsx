import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { KeyRound, ShieldOff, UserPlus } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DeviceSessionsPanel, MyAccountPanel } from '@/components/users/account-panels'
import { CreateUserDialog } from '@/components/users/create-user-dialog'
import { QuickConnectDialog } from '@/components/users/quick-connect-dialog'
import { UserManagementPanel } from '@/components/users/user-management-panel'
import { useAuthStatus, useSessions, useUsers } from '@/hooks/use-auth'
import { isUsersTab, resolveUsersTab, type UsersTab } from '@/lib/users-tab'

export const Route = createFileRoute('/users')({
  validateSearch: (search: Record<string, unknown>): { tab?: UsersTab } =>
    isUsersTab(search.tab) ? { tab: search.tab } : {},
  component: UsersPage
})

const TRIGGER_CLS =
  'h-full flex-none gap-1.5 rounded-none px-1 text-subheadline font-medium text-muted-foreground transition-colors hover:text-foreground/80 data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:after:bottom-0'

function CountBadge({ value }: { value: number | undefined }) {
  if (value === undefined) return null
  return (
    <span className='rounded-full bg-muted px-1.5 text-caption font-semibold text-muted-foreground tabular-nums'>
      {value}
    </span>
  )
}

function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className='mx-auto flex max-w-md flex-col items-center gap-2 px-6 py-16 text-center'>
      <ShieldOff aria-hidden='true' className='size-7 text-muted-foreground' />
      <h1 className='text-title3 font-bold text-foreground'>{title}</h1>
      <p className='text-subheadline text-muted-foreground'>{children}</p>
    </div>
  )
}

function UsersPage() {
  const { data: status, isPending: statusPending } = useAuthStatus()
  const { tab: searchTab } = Route.useSearch()
  const navigate = useNavigate({ from: '/users' })
  const [createOpen, setCreateOpen] = useState(false)
  const [quickConnectOpen, setQuickConnectOpen] = useState(false)

  const isAuthenticated = status?.authenticated === true
  const isAdmin = isAuthenticated && status?.user?.role === 'admin'
  const users = useUsers(isAdmin)
  const sessions = useSessions(isAuthenticated, status?.user?.id)

  if (statusPending) {
    return <p className='px-6 py-16 text-center text-footnote text-muted-foreground'>認証状態を確認中…</p>
  }

  if (!status?.authEnabled || !isAuthenticated || !status.user) {
    return (
      <Notice title='ユーザー管理は利用できません'>
        このサーバーでは認証が無効になっています。ユーザー・Quick Connect・デバイスセッションを管理するには、
        サーバーで認証を有効化して管理者アカウントを作成してください。
      </Notice>
    )
  }

  const user = status.user
  const tab = resolveUsersTab(searchTab, isAdmin)
  const setTab = (next: string) => {
    if (isUsersTab(next)) void navigate({ search: { tab: next }, replace: true })
  }

  return (
    <Tabs value={tab} onValueChange={setTab} className='flex flex-1 flex-col gap-0'>
      <div className='sticky top-0 z-10 shrink-0 border-b border-border bg-background'>
        <div className='mx-auto flex h-page-header w-full max-w-[1360px] items-stretch gap-6 px-4 sm:px-6'>
          <h1 className='hidden shrink-0 self-center text-title3 font-bold text-foreground lg:block'>ユーザー管理</h1>
          <div className='min-w-0 flex-1 overflow-x-auto'>
            <TabsList variant='line' className='h-full! justify-start gap-5 p-0'>
              {isAdmin && (
                <TabsTrigger value='users' className={TRIGGER_CLS}>
                  ユーザー一覧
                  <CountBadge value={users.data?.users.length} />
                </TabsTrigger>
              )}
              <TabsTrigger value='sessions' className={TRIGGER_CLS}>
                接続デバイス
                <CountBadge value={sessions.data?.sessions.length} />
              </TabsTrigger>
              <TabsTrigger value='account' className={TRIGGER_CLS}>
                マイアカウント
              </TabsTrigger>
            </TabsList>
          </div>
          <div className='flex shrink-0 items-center gap-1.5 self-center'>
            <Button variant='outline' size='sm' onClick={() => setQuickConnectOpen(true)}>
              <KeyRound className='size-3.5' />
              <span className='hidden sm:inline'>Quick Connect</span>
              <span className='sm:hidden'>QC</span>
            </Button>
            {isAdmin && (
              <Button size='sm' onClick={() => setCreateOpen(true)}>
                <UserPlus className='size-3.5' />
                <span className='hidden sm:inline'>ユーザー追加</span>
              </Button>
            )}
          </div>
        </div>
      </div>

      <div className='mx-auto w-full max-w-[1360px] flex-1 px-4 py-5 sm:px-6'>
        {isAdmin && (
          <TabsContent value='users' className='mt-0'>
            <p className='mb-3 text-footnote text-muted-foreground'>
              無効化・権限変更・メールアドレス変更・パスワードリセットを行うと、対象ユーザーの全デバイスセッションは即時失効します。
            </p>
            <UserManagementPanel
              users={users.data?.users ?? []}
              currentUserId={user.id}
              isPending={users.isPending}
              isError={users.isError}
            />
          </TabsContent>
        )}
        <TabsContent value='sessions' className='mt-0'>
          <DeviceSessionsPanel
            sessions={sessions.data?.sessions ?? []}
            isPending={sessions.isPending}
            isError={sessions.isError}
          />
        </TabsContent>
        <TabsContent value='account' className='mt-0'>
          <MyAccountPanel user={user} />
        </TabsContent>
      </div>

      <QuickConnectDialog
        open={quickConnectOpen}
        onOpenChange={setQuickConnectOpen}
        enabled={status.quickConnectEnabled}
      />
      {isAdmin && <CreateUserDialog open={createOpen} onOpenChange={setCreateOpen} />}
    </Tabs>
  )
}

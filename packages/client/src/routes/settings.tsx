import { createFileRoute } from '@tanstack/react-router'
import type * as React from 'react'
import { EncodeTab } from '@/components/settings/encode-tab'
import { AboutTab, DisplayTab } from '@/components/settings/general-tabs'
import { StatusTab } from '@/components/settings/status-tab'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useCanManageServer } from '@/hooks/use-auth'

export const Route = createFileRoute('/settings')({
  component: SettingsPage
})

const TRIGGER_CLS =
  'h-full flex-none rounded-none px-1 text-subheadline font-medium text-muted-foreground transition-colors hover:text-foreground/80 data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:after:bottom-0'

interface TabDef {
  value: string
  label: string
  adminOnly: boolean
  Component: () => React.ReactNode
}

// User / account management lives on /users; this page is system-only.
const TABS: readonly TabDef[] = [
  { value: 'status', label: 'システム状態', adminOnly: true, Component: StatusTab },
  { value: 'encode', label: 'エンコード設定', adminOnly: true, Component: EncodeTab },
  { value: 'display', label: '表示設定', adminOnly: false, Component: DisplayTab },
  { value: 'about', label: 'サーバー情報', adminOnly: false, Component: AboutTab }
]

function SettingsPage() {
  const canManageServer = useCanManageServer()
  const tabs = TABS.filter((t) => canManageServer || !t.adminOnly)

  return (
    <Tabs
      key={canManageServer ? 'admin' : 'member'}
      defaultValue={canManageServer ? 'status' : 'display'}
      className='flex flex-1 flex-col gap-0'
    >
      <div className='sticky top-0 z-10 shrink-0 border-b border-border bg-background'>
        <div className='mx-auto flex h-page-header w-full max-w-[1360px] items-stretch gap-6 overflow-x-auto px-4 sm:px-6'>
          <h1 className='hidden shrink-0 self-center text-title3 font-bold text-foreground lg:block'>システム設定</h1>
          <TabsList variant='line' className='h-full! justify-start gap-5 p-0'>
            {tabs.map((t) => (
              <TabsTrigger key={t.value} value={t.value} className={TRIGGER_CLS}>
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
      </div>

      {tabs.map(({ value, Component }) => (
        <TabsContent key={value} value={value} className='mx-auto mt-0 w-full max-w-[1360px] flex-1'>
          <Component />
        </TabsContent>
      ))}
    </Tabs>
  )
}

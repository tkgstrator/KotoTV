import { createFileRoute } from '@tanstack/react-router'
import type * as React from 'react'
import { AccountTab } from '@/components/settings/account-tab'
import { EncodeTab } from '@/components/settings/encode-tab'
import { AboutTab, DisplayTab, PlaybackTab } from '@/components/settings/general-tabs'
import { StatusTab } from '@/components/settings/status-tab'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useCanManageServer } from '@/hooks/use-auth'

export const Route = createFileRoute('/settings')({
  component: SettingsPage
})

const TRIGGER_CLS =
  'h-full rounded-none px-0 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground/80 data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:after:bottom-0'

interface TabDef {
  value: string
  label: string
  adminOnly: boolean
  Component: () => React.ReactNode
}

const TABS: readonly TabDef[] = [
  { value: 'status', label: 'ステータス', adminOnly: true, Component: StatusTab },
  { value: 'playback', label: '再生', adminOnly: false, Component: PlaybackTab },
  { value: 'encode', label: 'エンコード', adminOnly: true, Component: EncodeTab },
  { value: 'display', label: '表示設定', adminOnly: false, Component: DisplayTab },
  { value: 'account', label: 'アカウント', adminOnly: false, Component: AccountTab },
  { value: 'about', label: '情報', adminOnly: false, Component: AboutTab }
]

function SettingsPage() {
  const canManageServer = useCanManageServer()
  const tabs = TABS.filter((t) => canManageServer || !t.adminOnly)

  return (
    <Tabs
      key={canManageServer ? 'admin' : 'member'}
      defaultValue={canManageServer ? 'status' : 'playback'}
      className='flex flex-1 flex-col'
    >
      <div className='sticky top-0 z-10 flex h-page-header w-[600px] max-w-full shrink-0 overflow-x-auto bg-background'>
        <TabsList variant='line' className='h-full! w-full gap-0 p-0'>
          {tabs.map((t) => (
            <TabsTrigger key={t.value} value={t.value} className={TRIGGER_CLS}>
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>

      {tabs.map(({ value, Component }) => (
        <TabsContent key={value} value={value} className='mt-0 flex-1'>
          <Component />
        </TabsContent>
      ))}
    </Tabs>
  )
}
